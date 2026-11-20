# airbag_math: adversarial review

Two passes. The **second pass** (below) builds on the first and does not repeat it. The **first pass** (further down, from "First pass" on) holds the code fixes F1–F6, the deployed-program findings P1–P5 and the extreme-state fixture.

# Second pass

Date: 2026-11-20. Scope: everything under `crates/airbag_math/`, plus how the programs call it (read only: `crates/airbag_guard/src/pricing.rs`, `programs/airbag_claims/src/instructions/buy.rs`, `programs/airbag_rungs/src/instructions/oracle.rs`).

The first pass covered the arithmetic: extreme inputs, overflow, ulp-level monotonicity, Φ⁻¹ tails and bit-exactness. This pass asks a different question: **who controls the inputs the money depends on, and can they move them?** It also retries the areas the first pass covered with new tools:
- splitting trades into k pieces;
- the solvency guard inside the exact-output search;
- the LUT Φ at fine resolution.

**Result.**
- **Two High findings, both about who chooses an input. Neither is an arithmetic bug.**
  - **F7:** the premium's loading is priced on the buyer's own fill, which the buyer can lower with a fee-free self-sandwich inside the stale-pool z-band. **Fixed in the crate** with additive functions (`claim_premium_floored`, `claim_quote_floored`). The programs must adopt them.
  - **P6:** the permissionless EWMA vol crank lets the cranker choose which recent print to post, and that biases σ̂ about 28 % low. The fix is a sampling rule in the rungs program, and is recommended. The crate documents the requirement and pins both the robust and the vulnerable behaviour in a test.
- **Two Info notes** (I5, I6).
- **Five checks that held**, now regression tests (V1–V5).
- **Tests:** `cargo test -p airbag_math --locked` passes **76/76** (was 70; new: `tests/review2.rs`, 6 tests), also with `--features opcount`.
- **Gates:** clippy `--all-targets -D warnings` is clean in both feature modes; so are `cargo doc` with `-D warnings` and the `wasm32v1-none` no_std build. `airbag_guard` (tests, no default features) and the three programs (`--tests`) still type-check.
- **Public API:** no existing signature or default-build result changed. Two functions were added.
- **Inputs re-checked today:**
  - Mainnet `getAccountInfo` on ProgramData `4wBVEijk6s6F9NuYmTRxbMWPfAaFXRsNq54haAf88piF` (context slot 471,659,624) still reports deploy slot 457,158,853 and upgrade authority `2TBg1fasPKnBczbtJpvD6LmEUxNnCoigTDQHB3VnUpv7`.
  - `tests/data/pm_amm_golden.json` is byte-identical to `spikes/pm-amm/golden.json` (sha256 `66f025ab…710fcded`).
  - `spikes/pm-amm/pm_amm.so` still hashes to `cd12a8a7…b0b3a457`.
  - So the bit-exact replica, 109/109 golden vectors and 5,184/5,184 extreme-state swaps, still describes the live program.
- **Mutation check:** disabling the floor (`base = pool` always) makes R11 and R12 fail.

| id | severity | where | finding | status |
|---|---|---|---|---|
| F7 | **High** (economics) | `premium::claim_premium`, `claim_quote`; PLAN "Price"; `airbag_guard::pricing::buy_cost` | the loading `m`, `λ` is priced on `p̄`, the buyer's own fill. A fee-free `YesToNo` → `buy_claim` → `NoToYes` in one transaction lowers `p̄` and leaves the pool where an honest buy would. The reserve's take falls 10–24 % at a 0.1 z move (the default `max_dz`) and 19–42 % at 0.2 | **fixed in the crate**: `claim_premium_floored`, `claim_quote_floored` (floor `p̄` at the anchor D\*). Programs must switch to them. R11, R12 |
| P6 | **High** (protocol; when the keeper cranks less often than every ~90 s) | `vol::ewma_variance_update` as `airbag_rungs::vol_sample` uses it | the cranker may post any fresh print (≤ 30 s old, ≥ 60 s after the last one). Picking the one that lowers the variance most gives σ̂ ≈ 0.72·σ, which cuts a 52-h rung's D\* from 10 % to 3.6 %. Choosing only *when* to crank cannot bias it | recommended: a deterministic sample (crossing rule on a grid). Documented in `vol.rs`. R13, `scripts/ewma_crank_sim.py` |
| I5 | Info | `quote::*` with `now < last_accrual_ts` | the accrual is a no-op and the swap uses `L_eff(now) > L_eff(last)`: an exact replay of the program at that clock, but not what the next transaction will see | callers must pass the cluster clock |
| I6 | Info | `pricing::*_lut` → `norm_inv_cdf`, in `airbag_vault` `anchor_z` | the LUT D\* is exactly 0 or 1 once \|d₂\| ≥ 6, and Φ⁻¹(0 or 1) is `Domain`, so `reanchor` reverts on rungs whose anchor is decided | recommended: clamp to [10⁻⁴, 1 − 10⁻⁴] first |
| V1 | held | pm-AMM replica | splitting a trade into k pieces never beats one trade: 205 split round trips, best gain −1 base unit; k-piece USDC→YES buys never mint more YES than one buy | R14 |
| V2 | held | `quote_exact_out` with guards | on recorded states where the solvency guard bites (P2), a guarded "unreachable" is never contradicted by a passing input within 300 base units of the unguarded quote, and a guarded quote never differs from the unguarded one | R16 (withheld for now) |
| V3 | held | `pm_amm::cdf_lut` (all LUT pricing, every swap) | monotone at every 2⁻¹⁶ step over [−6, 6] and every ulp within ±256 of all 2,049 nodes. The exploration also covered 2⁻²⁰ steps and ±2,000 ulps: 0 decreases | R15 |
| V4 | held | `vol::ewma_variance_update` | robust to stopping-time sampling: σ̂/σ = 1.006, vs 0.993 honest | R13 |
| V5 | held | `claim_premium_floored` | with `p_floor ≤ p̄` it is bit-identical to `claim_premium` (20,000 random inputs). It never charges less. The pool, fee, event and gas terms are unchanged. `reserve_contribution ≥ 0` holds on the replica | R12 |

## F7 (High): the loading can be shrunk with a fee-free self-sandwich

**Where.**
- `premium::claim_premium` and `claim_quote` evaluate PLAN's `π = X·[2p̄·m·(1+λ) + 2p̄·f + e] + g` with `p̄ = ⌈swap_in / 2X⌉`, the buyer's own fill.
- `airbag_guard::pricing::buy_cost` does the same on-chain, from balance deltas.
- `buy_claim` checks the pool's z-band against the anchor (default `max_dz_e4 = 1000`, i.e. 0.1; `programs/airbag_rungs/src/logic.rs`) **before** the swap only.

**Mechanism.** In one transaction the buyer:
1. sends `YesToNo` (fee-free), lowering the pool's z by up to `max_dz` (the band still passes);
2. calls `buy_claim`: the `UsdcToYes` fill is cheaper, so `p̄` and every term priced on it shrink;
3. sends `NoToYes` (fee-free) back to the price an honest buy would have left.

Why it works:
- The curve is path-independent, so the pool ends in the honest end state (within 200 base units on the replica). The vault's LP position is unaffected.
- The buyer pays the missing curve cost in YES/NO pairs instead of USDC. That part is zero-sum (pairs redeem 1:1).
- Only the loading on `p̄` is lost: `(m(1+λ) − 1)·(swap_in − swap_in′)`. The reserve loses it and the buyer keeps it.

**Reproduction.** `tests/review2.rs` R11 `self_sandwich_shrinks_the_loading_and_the_anchor_floor_removes_it`:
- Setup: the bit-exact replica, a pool one hour after seeding, X = 100 USDC, m = 1.25, λ = 10 %. Printed with `--nocapture`, $10K pool:

| rung | z move | reserve's take, honest | sandwiched | cut | sandwiched, with the anchor floor | `(m(1+λ)−1)·2X·D*` | buyer's gain with the floor |
|---|---|---|---|---|---|---|---|
| 1 % | 0.1 | 0.799 | 0.610 | 23.6 % | 1.122 | 0.750 | −0.313 |
| 1 % | 0.2 | 0.799 | 0.462 | 42.1 % | 1.517 | 0.750 | −0.700 |
| 3 % | 0.1 | 2.350 | 1.868 | 20.5 % | 3.269 | 2.250 | −0.893 |
| 10 % | 0.1 | 7.679 | 6.423 | 16.4 % | 10.372 | 7.500 | −2.624 |
| 10 % | 0.2 | 7.679 | 5.328 | 30.6 % | 13.292 | 7.500 | −5.485 |
| 25 % | 0.1 | 18.949 | 16.634 | 12.2 % | 24.392 | 18.750 | −5.317 |
| 35 % | 0.1 | 26.425 | 23.696 | 10.3 % | 33.060 | 26.250 | −6.487 |
| 35 % | 0.2 | 26.425 | 21.096 | 20.2 % | 39.994 | 26.250 | −13.280 |

(USDC. The $1K pools in the same test give 10.0–21.8 % at 0.1 and 19.5–39.4 % at 0.2.)

- A 0.2 move is reachable when the pool sits at the top of the band and the buyer pushes it to the bottom. At 10 % that cut (2.35 USDC) is about 90 % of the `λ` margin (`λ·m·X·2p̄` ≈ 2.6 USDC).
- Inventory needed, for example at 10 %, $10K, 0.1: 677 YES (≈ $68) plus 3.4 NO, reusable claim after claim.

**Fix in the crate (additive, signatures unchanged).**
- `premium::claim_premium_floored(cover, p̄, p_floor, &params)` and `premium::claim_quote_floored(&market, now, cover, &params, p_floor, guards, max_in)` price the loading on `p_eff = max(p̄, p_floor)`: `π = X·[2·p_eff·m·(1+λ) + 2p̄·f + e] + g`. The pool and fee terms stay on the real fill.
- With the buy gate's D\* as the floor, the loading never falls below `(m(1+λ) − 1)·2X·D*` (R11 asserts it), and the sandwich becomes a loss at every rung tested.
- What is left for a buyer is at most the loading on the honest buy's own price impact, `2X·(p̄ − D*)·(m(1+λ) − 1 + f)`, which R11 also asserts. That is margin above PLAN's formula evaluated at the anchor.
- An honest buy at or above the anchor pays exactly what it paid before. A buy into a pool that lags *below* the anchor pays the anchor-level loading, as intended.
- `claim_premium` and `claim_quote` are unchanged bit for bit; they now route through the same code with floor 0.
- CU proxy: 11,096 floored vs 8,322 (two more multiplies).

**Required downstream** (outside this crate's path; not changed here):
- `airbag_guard::pricing::buy_cost` should call `claim_premium_floored(cover, p̄, dstar, params)`.
- `buy_claim` should pass its gate's I80F48 D\*, not `dstar_bps` (flooring at bps would lose up to 1 bp).
- Keepers and the app should quote with `claim_quote_floored` and the same D\*.
- Optionally, also check the band after the swap.

## P6 (High, protocol): the EWMA crank can be biased by choosing the print

**Where.**
- `programs/airbag_rungs/src/instructions/oracle.rs` `handle_vol_sample` accepts any print with `publish_time ≥ now − vol_max_age_s` (30 s) and `publish_time − last_publish_time ≥ vol_min_interval_s` (60 s).
- It then applies `vol::ewma_variance_update` via `airbag_guard::pricing::ewma_update`.

**Why the formula is not the problem.**
- For `Δt ≪ h` the update is `var + (ln2/h)·(r²·year − var·Δt)`. Over contiguous intervals it tracks realised quadratic variation.
- Wald's identity (`E[r²] = σ²·E[Δt]` at any stopping time) means a cranker who only chooses *when* to sample cannot bias it.
- A cranker who picks *which past print* to post can, because hindsight selection is not a stopping time.

**Reproduction.**
- R13 `ewma_sampler_resists_stopping_times_but_not_hindsight`: the crate's fixed-point function, a simulated 3-day σ = 70 % path at one print per second, h = 6 h. σ̂/σ:
  - honest 60-s grid: **0.993**;
  - "crank as soon as the return is small", a stopping time: **1.006**;
  - "at last + 90 s, post the print of the last 30 s that lowers the variance most": **0.719**.
- `scripts/ewma_crank_sim.py`, the f64 mirror with an honest keeper on a fixed grid competing with the attacker (3 seeds each):

| keeper cadence | honest only | with the hindsight cranker |
|---|---|---|
| 60 s | 1.003 | 1.003 (no window if the keeper never misses a slot) |
| 120 s | 1.005 | 0.756 |
| 300 s | 1.000 | 0.729 |
| 1,800 s | 1.010 | 0.722 |

- **Impact.** At σ̂ = 0.72·σ, a 52-h rung's D\* (σ = 70 %) falls from 2 % to 0.2 %, from 10 % to 3.6 % and from 30 % to 23 % (scipy). Every consumer of D\* follows it:
  - the 1–35 % sales band;
  - the stale-pool z-band;
  - the re-anchor target;
  - with F7's fix, the premium floor.
- **Cost to the attacker.** About one transaction per 90 s.

**Recommended fix** (rungs program): bind each sample to exactly one print.
- Require the checkpoint crossing rule `prev_publish_time < t_k ≤ publish_time` at `t_k` = the latest grid point `k·vol_min_interval_s` not yet sampled. "Latest", so a cranker cannot choose among several past grid points.
- Each sample is then a stopping time, and R13's "stopping" case shows that is unbiased.
- Until then, run the keeper at a 60-s cadence and alert on any sample it did not post.
- A related minor point: the same chosen print sets `last_return_sigmas_e4` for the 4σ breaker, so selection can also nudge the breaker.

## I5 (Info): quotes at a clock before `last_accrual_ts`

- `quote::fresh`, `quote_swap`, `quote_exact_out`, `claim_quote` and `reanchor_exact` replay the program at `now`.
- With `now < market.last_accrual_ts`, the vendored accrual is a no-op (`dt ≤ 0`, `accrual.rs`), and `swap` then prices the stored reserves with `L_eff(now) > L_eff(last_accrual_ts)` (`ix.rs` `swap`).
- That is exactly what the program would compute at that clock, but not what the next transaction will see, because it runs at a later clock.
- Keepers and the app must pass the cluster clock (the Clock sysvar, or the block time of a recent slot), not local wall time.

## I6 (Info): a decided anchor cannot be re-anchored

- `pricing::digital_below_lut` and `digital_above_lut` return exactly 0 or 1 once \|d₂\| ≥ 6, because the LUT clamps (README).
- `airbag_vault`'s `anchor_z` passes D\* to `norm_inv_cdf`, which returns `Domain` for 0 and 1. So `reanchor` reverts for rungs whose anchor is decided.
- `buy_claim` is unaffected: its 1–35 % sales band fails first.
- Recommended: clamp the anchor to the program's own Φ⁻¹ range, [10⁻⁴, 1 − 10⁻⁴] (`PRICE_LOWER_BOUND` and `PRICE_UPPER_BOUND`), before Φ⁻¹.

## Recommended PLAN.md changes (second pass)

1. **Airbag spec → Price.** Write `π = X·[2·max(p̄, D*)·m·(1+λ) + 2p̄·f + e] + g` with `f = 1/49`.
   - D\* is the buy gate's oracle anchor; the loading is never priced below it.
   - `p̄ = ⌈swap_in / 2X⌉` stays the pool term, so `π ≥ amount_in`.
   - Verification: add the self-sandwich (fee-free swaps around `buy_claim` in one transaction) to the adversarial tests, together with "stale-pool buys".
2. **Vault → re-anchoring / EWMA sampler.**
   - Samples are deterministic: the crossing rule at the latest unsampled grid time, never a cranker-chosen fresh print.
   - Until then, the keeper cranks every 60 s.
   - Clamp the anchor to [10⁻⁴, 1 − 10⁻⁴] before Φ⁻¹.
3. **Architecture.** On-chain premium: `airbag_math::claim_premium_floored`. Off-chain quotes: `claim_quote_floored`, with the same D\*.
4. **Verification.** `cargo test -p airbag_math --locked` now includes `tests/review2.rs`. Port R11 (self-sandwich) and R13 (selective crank) to the programs' LiteSVM tests once they run there.

## Files changed by the second pass

- `src/premium.rs`: `claim_premium_floored` and `claim_quote_floored` (new). `claim_premium` and `claim_quote` route through the same code and are unchanged bit for bit.
- `src/lib.rs`: re-exports.
- `src/vol.rs`: the module docs on deterministic sampling.
- `tests/review2.rs` (new, R11–R16).
- `examples/opcount.rs`: two rows.
- `scripts/ewma_crank_sim.py` (new).
- `README.md`: counts, API, CU rows, findings 11 and 12, the test table.
- `REVIEW.md`: this section.

# First pass

Date: 2026-11-20. Scope: everything under `crates/airbag_math/`. I tried to break it with:
- extreme inputs: pool price 0.5–99.5 %, τ from 0 to 2³¹ s, σ from 1 ulp to absurd, barriers from 1 ulp away to S/B ≥ 2³¹;
- fixed-point overflow and underflow, including I80F48::MIN/MAX, ±2³¹ and ±1 ulp;
- rounding direction and splitting of trades;
- monotonicity, and the tails of Φ⁻¹;
- mismatch against the deployed program, both on `spikes/pm-amm/golden.json` and on 5,544 new vectors recorded from the deployed ELF at extreme states.

Public function signatures are unchanged. Two public *behaviours* changed on purpose (F2): `PremiumParams::new` now uses the exact fee rate, and `ClaimQuote::p_bar` is now `⌈swap_in / 2X⌉`. Code that depends on the crate (e.g. `airbag_guard`) should read F2.

**Result.**
- **The replica is bit-exact on everything tested:** 109/109 golden vectors (the fixture is byte-identical to `spikes/pm-amm/golden.json`, sha256 `66f025ab…0fcded`), 5,184/5,184 new extreme-state swaps.
- **Fixed in the crate:**
  - **2 Medium:** an endless loop in `reanchor_exact`, and premiums that did not cover the swap they pay for.
  - **3 Low:** a negative probability returned by `norm_cdf(−2³¹)`, and two panics on edge inputs.
  - **1 hardening change** (F6).
- **Found in the deployed pm-AMM, with consequences for the plan:**
  - **P1 (High for scaling):** a pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation.
  - **P2 (Medium):** the program's solvency guard (6015) can block `buy_claim` on deep-OTM rungs for some seconds.
  - **P3 (Medium, model):** the "rung is worth ≥ ½ at the touch" replication argument fails for up barriers.

Tests: `cargo test` 69/69 (was 54), also with `--features opcount`. Clippy (`--all-targets -D warnings`) and `cargo doc` with `-D warnings` are clean in both feature modes, and the `wasm32v1-none` build succeeds. All 5 code fixes were mutation-checked: reverting each one makes its regression test fail.

> **Update, 2026-11-20 (later).** Resolved: every workspace member now exists. `cargo test -p airbag_math --locked` passes (70/70, including the new `tests/f64_sweep.rs`) inside the workspace, against the root `Cargo.lock`, which pins the same versions as this crate's lockfile. Also verified in the workspace: `airbag_guard` (tests, no default features) and the three programs (`--tests`) type-check against this crate.
>
> Changes after the review (public signatures and default-build results unchanged):
> - `tests/f64_sweep.rs` (new): measured max abs/rel error against f64 for every public real-valued function over the property-test ranges, with asserted bounds (README, "Against f64 over the property-test ranges").
> - README: the LUT-variant claim "≤ 10⁻⁹ beyond \|d\| = 6" holds for digitals only; touches reach (1 + S/K)·Φ(−6), measured 2.24·10⁻⁹. Corrected.
> - `src/pricing.rs` (`market_touch_odds`) and `src/pool.rs` (`anchor_price`): one or two multiplies were done on raw `I80F48` and so were missing from the `opcount` CU proxy. They now go through the counted `Fx` wrapper, which is the same type in the default build.
> - `examples/opcount.rs` and the README CU table: rows for the public functions that had none.
>
> **Environment note (at review time).** During the review another workstream added a root `Cargo.toml` workspace. It lists `programs/airbag_*` and `crates/pm_amm_cpi`, which do not exist yet, so plain `cargo test` inside `crates/airbag_math` currently fails at manifest loading. I could not change the root manifest (outside my assigned path). Every run quoted here was made on a byte-identical copy of the crate outside the repository: `rsync --checksum`, then `cargo test --offline` with the crate's own `Cargo.lock`.

Severity scale:
- **High:** loses funds or blocks a core flow at plausible scale.
- **Medium:** wrong money or a hang/DoS in a supported use.
- **Low:** wrong result or a panic only on edge inputs.
- **Info:** a documented limit.

## Summary

| id | severity | where | finding | status |
|---|---|---|---|---|
| F1 | Medium | `pm_amm::quote::reanchor_exact` | `lo + 1` overflows when `max_in = u64::MAX` and the target is never crossed: panic in debug, **endless loop in release** | fixed, `review.rs` R1 |
| F2 | Medium | `premium::{PremiumParams::new, claim_quote}` | the premium can be below `amount_in`: nominal 2 % fee (negative on 1,263 quotes ≥ 1 USDC at m = 1), and dust above 2X not charged (−1…−5 base units) | fixed, R4; `claims.rs` updated |
| F3 | Low | `fx::widen` → `normal`, `pool` | `x = −2³¹` widened to `I32F96::MIN`: in release `norm_cdf(−2³¹) = −1.113`, `norm_pdf(−2³¹) = φ(0)`; in debug both panic | fixed, R2 |
| F4 | Low | `pool::manipulation_cost_quadratic` | `delta.abs()` on `I80F48::MIN` panics in debug builds | fixed, R2 |
| F5 | Low | `pool::reanchor_plan` | unchecked `u0 − u*` in I32F96 panics in debug when (y − x)/L is near −2³¹ | fixed, R2/R3 |
| F6 | Info | `pricing::div_sat` | `d.abs()` on an I32F96 quotient that can equal MIN (no reproducer found) | hardened |
| P1 | High (scaling) | deployed pm-AMM | A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation. | reported privately; seed cap |
| P2 | Medium | deployed pm-AMM, solvency guard (6015) | on skewed (1–2 %) pools the solvency guard can reject swaps, buy_claim included, for some seconds after trading | documented; plan change |
| P3 | Medium | model (PLAN, champion §4.2) | up barriers do not mirror: at an up touch the rung is worth `Φ(−v/2) < ½`, so the escrow is worth 0.92–0.99·X; GBM-implied `m_up` = 1.007–1.052 | documented, R10; plan change |
| P4 | Low | `pool::*` continuous helpers | can deviate from the deployed program's exact amounts by more than the L·2⁻⁴⁸ the README claimed | README corrected |
| P5 | Low | `claim_quote` on tiny covers | on some pools a claim of ≲ 1,000 base units can need `p̄ > 1` (`InvalidInput`) | documented; minimum cover |
| I1 | Info | replica overflow fidelity | the program is built with `overflow-checks = true`; the replica matches only in a release build with that flag (the root profile sets it); a `now` near `i64::MIN` overflows the vendored accrual | README |
| I2 | Info | `touch_down`, `put/call_over_strike_v` | `Overflow` when `S/K ≥ 2³¹` (true value ≈ 0) | documented, test |
| I3 | Info | README accuracy claims | cheap readers at extreme states: LUT reader ≤ 2 ulp (claimed 1), exact-Φ reader ≤ 1.7·10⁻¹², linear rescale ≤ 2.0·10⁻⁶ (claimed 2.4·10⁻⁷) | README corrected, R8 |

What held up (no change needed) is listed under [Verified](#verified-no-change).

---

## Code findings (fixed)

### F1 (Medium): `reanchor_exact` hangs or panics with an unbounded inventory

- **Where.** `src/pm_amm/quote.rs`, the bisection after the doubling search: `while hi > lo + 1`.
- **Reproduction.** `quote::reanchor_exact(&m, now, I80F48::ONE, None, u64::MAX)` on any live market, for example the golden lifecycle state `swap/UsdcToYes/100000000@T0+60`.
  1. Every NoToYes size leaves the LUT price ≤ 1, so the doubling reaches `a = max_in = u64::MAX` with `lo = hi = u64::MAX`.
  2. `lo + 1` then overflows.
  3. In debug builds this panics (`quote.rs:222`, before the fix).
  4. In release builds it wraps to 0, so `hi > 0` stays true and `mid = u64::MAX` forever: an **endless loop**.
- **When it bites.**
  - The same happens for target 0 (YesToNo), or for any target the pool cannot cross.
  - The anchor is exactly 1 or 0 when the rung is decided, e.g. spot far below B with tiny v.
  - `u64::MAX` is how the crate's own tests and examples spell "no cap".
  - A keeper re-anchoring with that cap would hang.
- **Fix.** `while hi - lo > 1` (`hi ≥ lo` always holds).
- **Test.** `tests/review.rs` R1, `reanchor_exact_terminates_with_unbounded_inventory`, with targets 1, 0, ±1 ulp, 0.0001 and 0.9999. Reverting the fix makes it panic.

### F2 (Medium): a claim premium could fail to pay for its own swap

- **Where.** `src/premium.rs`.
- **Reproduction 1, the fee.** The program charges `fee_in = floor(A/50)` on the gross input A. That is up to `swap_in/49`, i.e. 2.0408 % of the curve input. The nominal 2 % of `PremiumParams::new` under-collects by `f²/(1−f) ≈ 0.04 %` of the pool cost. With m = 1 and λ = e = g = 0, `reserve_contribution < 0` on **1,263** of the ≥ 1-USDC quotes over all golden and extreme states (R4).
  - With g = $0.10 the gas allowance absorbs it up to a pool cost of about $250.
  - Above that, e.g. a $500 cover at p̄ = 0.35 with m = 1 and λ = 0, the reserve funds part of the swap.
- **Reproduction 2, the dust.** `p̄ = swap_in / tokens_out` charged only the 2X escrowed tokens. The `tokens_out − 2X` dust that the buyer keeps was paid out of `amount_in` but never charged. With the exact fee, `reserve_contribution` still went to −5 base units (e.g. bps 1000, X = 50: amount_in 78, out 108, premium 73).
- **Fix.**
  - `PremiumParams::new` uses `fee_rate_on_net()`, now exactly `⌈2⁴⁸/49⌉·2⁻⁴⁸`.
  - `claim_quote` uses `p̄ = ⌈swap_in·2⁴⁸ / 2X⌉·2⁻⁴⁸`, an integer ceiling, so `X·2p̄ ≥ swap_in`.
  - Together with `swap_in/49 ≥ floor(A/50) = fee_in` and the final ceiling, `reserve_contribution ≥ 0` for every `m ≥ 1` and `λ, e, g ≥ 0`.
  - `pm_amm_fee()` still gives the nominal 2 % for anyone reproducing PLAN's formula literally.
- **Side effect.** Covers of a few base units can now fail with `InvalidInput` (`p̄ > 1`). On the extreme states this added 6 such failures, all at X ≤ 25 base units.
- **Tests.**
  - R4 `claim_quote_premium_always_covers_the_swap`: 2,373 quotes, minimum contribution +1.
  - `claims.rs` `claim_quote_is_minimal_and_consistent`, updated.
  - Mutations that revert either half of the fix fail R4.
- **Splitting.** R5 `splitting_a_claim_never_pays_the_buyer`: k = 1, 2, 10, 100 claims in one second at 1, 10, 25 and 35 % never lower the total premium or the reserve's share. The ceiling per claim, the rounded-up p̄ and the program's floors all go against the buyer.

### F3 (Low): `norm_cdf(−2³¹)` returned a negative probability

- **Where.** `src/fx.rs` `widen`. It is documented as "None when |x| ≥ 2³¹" but accepted `x = −2³¹`, which becomes `I32F96::MIN`. `abs()` or negation of MIN then overflows.
- **Reproduction.** `normal::norm_cdf(I80F48::from_bits(-(1 << 79)))`:
  - release build: **−1.11336056536006**; `norm_pdf` of the same input gives 0.39894228040143 (φ(0));
  - debug build: both panic ("attempt to negate with overflow").
  - The same path is reachable through `pool::price_from_reserves` and `pool::reanchor_plan` when `(y − x)/L = −2³¹`.
- **Fix.** The range check is now symmetric. Out-of-range values take each caller's saturation branch (0 or 1). The internal round-trip test that asserted the old behaviour is corrected.
- **Test.** R2 `minus_two_pow_31_is_handled`.

### F4 (Low): `manipulation_cost_quadratic` panicked on `delta = I80F48::MIN`

- **Reproduction.** In debug builds, `pool::manipulation_cost_quadratic(0.1, I80F48::MIN, 1)` panics in `delta.abs()`. In release it wrapped and returned `Overflow` by luck.
- **Fix.** A range test. The result is now `InvalidInput`, as documented.
- **Test.** R2.
- **Coverage.** The original no-panic fuzz draws uniform i128 bit patterns, so it never hit MIN. The new fuzz (R3) concentrates on edges: 0, ±ulps, 1 ± ulps, powers of two, 10⁴, ±2³¹ and MIN/MAX, and extreme times.

### F5 (Low): `reanchor_plan` panicked on absurd reserves

- **Reproduction.** In debug builds, `pool::reanchor_plan(0, −2³¹ + 2⁻⁴⁸, 1, 0.9)` overflows in `u0 − u*` in I32F96 (`fixed` arith.rs:590).
- **Fix.** The edge computation now uses checked operations and returns `Overflow`.
- **Test.** R2, and R3 found it.

### F6 (Info): `div_sat` hardened

`Some(d) if d.abs() <= D_SAT` became a range test. `n.checked_div(v)` can return exactly `I32F96::MIN`. I found no realistic input that does, but the change costs nothing.

After F3–F6, R3 (`edge_heavy_inputs_never_panic`) ran 200,000 cases in a debug build with no panic. 50,000 run by default.

---

## Deployed-program findings (they change the plan)

All of these were measured on the **deployed bytecode**:
- program: `spikes/pm-amm/pm_amm.so`, sha256 `cd12a8a7…a457`;
- runtime: LiteSVM 0.16.0, through the spike harness used as a library (`scripts/review_xgen/`);
- recorded in `tests/data/pm_amm_extreme.json`;
- replayed bit-exactly by the replica (`tests/extreme.rs`).

The replica is exact, so the tables below were computed with it.

### P1 (High for scaling): a pm-AMM behaviour that matters for deep pools

A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation.

**Recommendations.**
1. Cap the seed per rung: $5K at launch (`VaultParams::max_seed_per_rung`).
2. Take every amount sent on-chain from `airbag_math::pm_amm`, which is bit-exact with the deployed program.

### P2 (Medium): the solvency guard can block buy_claim on deep-OTM rungs

**What happens.**
- On skewed (1–2 %) pools, the program's solvency guard (`InsufficientVault`, 6015) can reject swaps, `buy_claim` included, for some seconds after trading.
- Fresh pools never block a 10-USDC buy (replica: 600 of 600 seconds, seeds $300–$100K, 1 %–98 %).
- After one 1–100-USDC trade on a 1–2 % pool, 0–7 of the next 600 seconds block. The blocked seconds and the shortfall grow with the seed: up to 5,686 base units at $100K.

**Recommendations.**
1. Make `buy_claim` retry on 6015 in the next second.
2. Pre-check with `claim_quote(.., Some(&guards), ..)`, which fails exactly where the program would.
3. Watch the guard margin per rung in the keeper.
4. Size seeds as in P1.

### P3 (Medium, model): up barriers do not mirror down barriers

**The flaw.**
- PLAN ("Replication") and champion §4.2 say "at the moment of a touch, the rung is worth at least ½" and "up barriers mirror it".
- Under the same driftless GBM, ln S has drift −σ²/2. At an up touch (S = H) the mirror rung "S_T ≥ H" is worth `Φ(−v/2) < ½`.
- So the 2X escrow is worth `2Φ(−v/2)·X < X` when the reserve pays X.
- The GBM-implied multiplier is the other way round from down barriers (R10, `pricing::*`):

| σ | τ | distance | m_GBM down = touch/(2·D_B) | m_GBM up = touch/(2·D_H) | up escrow at the touch (worst case: touch at t0) |
|---|---|---|---|---|---|
| 0.7 | 24 h | 8 % | 0.9937 | 1.0067 | 0.9854·X |
| 0.7 | 52 h | 10 % | 0.9899 | 1.0109 | 0.9785·X |
| 0.7 | 168 h | 15 % | 0.9804 | 1.0222 | 0.9613·X |
| 0.6 | 960 h | 25 % | 0.9576 | 1.0524 | 0.9209·X |
| 1.2 | 168 h | 20 % | 0.9629 | 1.0439 | 0.9338·X |

**Consequences.**
- With an `m` table calibrated on down barriers, or `m ≈ 1.0` for weekly windows, up claims are priced below even the GBM fair value. Year-end up-ladders on the Hit Board (40 days, σ = 0.6) are about 5 % cheap.
- On each up-touch the reserve absorbs the shortfall.

**Recommendations.**
1. Restrict the "≥ ½" statement to down barriers.
2. Calibrate `m` per direction, with `m_up ≥ m_GBM,up`.
3. Size the reserve assuming the up-touch escrow recovers only `2Φ(−v/2)·X`.
4. Optionally, escrow `X/Φ(−v₀/2)` YES for up claims.

### P4 (Low): the continuous-curve helpers are approximations

`pool::buy_yes_with_usdc`, `reanchor_plan`, `manipulation_cost` and the marginal-impact helpers price the exact continuous curve. Against the deployed program they can be off by more than the "up to L·2⁻⁴⁸" the README used to claim, so `reanchor_plan` amounts for targets very close to the current price are not reliable. The README now gives both errors. Amounts must come from `pm_amm::quote`, which is exact.

### P5 (Low): tiny claims can fail to quote

On some pools the minimal buy for a few hundred YES can cost more than 1 USDC per escrowed YES, and `claim_quote` then fails with `InvalidInput`. Set a minimum cover of ≥ 1 USDC.

---

## Info and limits

- **I1 Overflow fidelity.** `anchor/Cargo.toml` at d5b407b sets `[profile.release] overflow-checks = true`.
  - On-chain, the raw `i128` operations in `mul_q48` and the handlers abort on overflow, while `fixed` operators wrap (no debug assertions).
  - The replica reproduces this only in a release build with `overflow-checks = true`. The repository's root `[profile.release]` sets it.
  - In this crate's debug tests both kinds of overflow panic.
  - Off-chain callers must pass real clocks: `now` near `i64::MIN` overflows `clamped_now − last_accrual_ts` in the vendored `accrual.rs:87`. That cannot happen on Solana, and the vendored file is left verbatim.
- **I2 Far barriers.** `touch_down`, `put_over_strike_v` and `call_over_strike_v` need `S/K` in I32F96 and return `Overflow` for `S/K ≥ 2³¹`, where the touch is ≈ 0. Ladders have `S/B ≤ 2.5`. The behaviour is pinned by `documented_limits`.
- **I3 Accuracy claims at extremes.** On the 216 extreme states (R8) the README bounds needed widening:
  - LUT price reader ≤ 2.00 ulp (claimed 1 ulp);
  - exact-Φ reader ≤ 1.69·10⁻¹² (claimed 1.5·10⁻¹²);
  - linear rescale ≤ 2.02·10⁻⁶ relative (claimed 2.4·10⁻⁷).
  - The README now gives both sets.
- **I4 Not verifiable here.** No SBF build: `cargo-build-sbf` is not installed and installing it was denied. The CU proxy and the platform-tools rustc compatibility remain unverified, unchanged from the original hand-off.

## Verified (no change)

| check | result | where |
|---|---|---|
| golden fixture identical to `spikes/pm-amm/golden.json`; every vector replayed against the on-chain post-state and token deltas | sha256 equal; 109/109 | `golden.rs` |
| replica vs the deployed ELF at extreme states: seeds 1 %–99 %; deposits from 1,000 base units to 10 M USDC; durations 330 s–365 d; clocks at the deposit second, +1 s and 1 s before expiry; 6 directions × 1 / 50 / 10⁶ / 10¹² | 5,184/5,184: 2,904 swaps bit-exact; 2,167 program errors with the same code; 113 token-CPI failures reached with the math passing | `extreme.rs` |
| monotonicity, dense grids: touch and D\* in B (4,000 points × 4 τ), touch_up in H, touch in τ (2,000 points) and σ (5,000 points), exact and LUT variants | 0 violations | R6 |
| Φ, φ at the Hart split ±7.07, the cutoff ±37, ±9 and 0 (±5,000 ulps) | monotone | review exploration |
| Φ⁻¹ across the AS 241 branch points (\|p − ½\| = 0.425, r = 5) and at every p ≤ 2⁻³⁵ and its mirror | monotone; tails exactly antisymmetric | R7 |
| 80-digit accuracy fixture covers p = 2⁻⁴⁸ and 1 − 2⁻⁴⁸, z ∈ [−9, 9] and D\* at B/S 0.61–0.999 | ≤ 1 ulp (unchanged) | `accuracy.rs` |
| `quote_exact_out` minimality on extreme states | 2,934 quotes: one unit less is always short, and no smaller input within 200 reaches the target | review exploration |
| `gross_for_net` vs the program's fee rule | exact minimum for every net < 300,000, 200,000 random nets, and the top of the u64 range | R9 |
| D\*, touch and LUT variants at v = 0, tiny v, B one ulp below S, BTC prices in base units (≥ 2³¹) | correct limits, finite results | review exploration |

## Recommended PLAN.md changes

1. **Airbag spec → Price.**
   - Write `f = 1/49` (≈ 2.0408 %, the exact fee on the curve input), or charge the quote's exact `fee_in`.
   - Define `p̄ = swap_in / 2X`, rounded up: the buyer pays for the whole swap, dust included.
   - `buy_claim` must enforce `π ≥ amount_in` (`reserve_contribution ≥ 0`). `claim_quote` now guarantees it for `m ≥ 1` and `λ, e, g ≥ 0`.
2. **Vault / Capital plan.**
   - Cap the per-rung seed (P1). A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation.
3. **buy_claim flow.**
   - Retry on 6015 in the next second, and pre-check with `claim_quote(.., Some(&guards), ..)`.
   - Expect 6015 rejections on deep-OTM rungs (P2) and alert on the per-rung guard margin.
   - Set a minimum cover of ≥ 1 USDC (P5).
4. **Replication.**
   - The "≥ ½ at the touch" property is down-only.
   - Keep per-direction `m` tables, with `m_up ≥` GBM-implied (1.007–1.05 in the table above).
   - Size the reserve for the up-touch escrow shortfall `X·(1 − 2Φ(−v/2))` (P3).
5. **Verification.**
   - Add `tests/extreme.rs` and `tests/review.rs` to CI.
   - Regenerate `pm_amm_extreme.json` with `scripts/review_xgen` whenever the pm-AMM ProgramData slot changes (already a breaker trigger).
   - ~~Fix the root workspace members, or add stubs, so that `cargo test` works in `crates/airbag_math` again.~~ Done: the members exist and the suite passes in the workspace.
6. **Architecture.** Use `pool::*` only for analytics and bands. Every amount that is sent on-chain comes from `pm_amm::quote` or `premium::claim_quote`.

## Files changed by the review

- `src/pm_amm/quote.rs` (F1), `src/premium.rs` (F2), `src/fx.rs` (F3), `src/pool.rs` (F4, F5), `src/pricing.rs` (F6), `src/tests_internal.rs` (round-trip test corrected for F3).
- `tests/claims.rs` (F2 semantics), `tests/review.rs` (new, R1–R10 and `documented_limits`), `tests/extreme.rs` (new).
- `tests/data/pm_amm_extreme.json` (new; 1.3 MB, recorded from the deployed ELF).
- `scripts/review_xgen/{main.rs, Cargo.toml.txt, compact.py}` (new; the generator and its compactor).
- `README.md` (test counts, the F2 semantics, evidence rows, findings 3, 4, 6, 9 and 10, limitations), `REVIEW.md` (this file).
