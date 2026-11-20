# Monte Carlo v2: corrected capital model and launch setups

Status 2026-11-20, **[pre-launch]**. This replaces the capital conclusions of `REPORT.md` (v1), which is left untouched.

- **Reproduce:** run `python3 -I run_v2.py` in `research/montecarlo/` (about 43 min for stages 1–3). Then run `python3 -I run_v2.py --setups-from out/results_v2.json` (about 13 min) for the three setups.
- **Other modes:** `--quick` takes about 4 min and writes to `out/quick/`; `--selftest` runs 16 tests, all passing; `--exact` rebuilds `out/pmamm_exact.json` from the bit-exact replica through `pmamm_cli/`.
- **Outputs:** `out/results_v2.json` holds every number below; `out/tables_v2.md` holds the generated tables.
- **Run one heavy process at a time.**

All dollar figures are for the live period from 27 Nov 2026 to 1 Jan 2027, at the published margin λ = 0.30. Gate leakage means outsiders take 15% of the corrected Σ V0/2 benchmark plus 15% of the price impact left in pools, plus the pm-AMM depth allowance (§1.5). "Realistic / caps" means expected demand / demand five times higher so the caps bind. Everything is out of sample, as in v1.

## Summary for the owner

**What was wrong.**
- v1 treated every pool as if its whole seed were trading liquidity.
- On the deployed pm-AMM, a deposit D at price P builds a pool worth only D·v(P). Pinned to the on-chain golden vectors and the bit-exact replica:

| P | 1% | 2% | 5% | 10% | 20% | 35% | 50% |
|---|---|---|---|---|---|---|---|
| v(P) | 1.1% | 2.3% | 6.2% | 13% | 29% | 60% | 100% |

- The rest of D comes back to us as leftover outcome tokens, which are still a full set of pairs.
- So v1 overcharged leakage about tenfold: its benchmark was $3,600 / $8,000 / $31,000 for Starter / Lean / Target, and the real one is $288 / $790 / $3,051.
- But v1 also overstated depth, which decides how big a claim can be filled.

**What the corrected model says**

1. **The gate now passes for every tier as written**, at every margin tested, even λ = 0. With the plan's seeds and rules the expected vault result is Starter +$322 / +$415, Lean +$758 / +$1,244, Target +$1,964 / +$4,527, with ruin 0.00% everywhere. v1 had Starter and Target failing.
2. **The plan as written barely works as a product.**
   - Starter's $350 weekend pools are too shallow to fill even a $10 cover within the 10% price-impact rule. It sells about 1 Phoenix cover a month, against 76 in v1. Halving the seeds (v1's advice) makes that zero.
   - The plan's "per rung ≤ 5 × pool value" cap throws away 32–48% of all claims. Removing it takes realistic claims from 77 to 114 at Starter, 201 to 389 at Lean and 499 to 819 at Target, and raises the expected result at each tier.
3. **The reserve buys traction; seeds do not.**
   - Once a weekend rung has about $1,000 and a Hit Board rung about $250, more seed adds almost no claims. It mostly adds leakage, deep-pool exposure (§1.5) and contract exposure.
   - Example, Starter grid: weekend seed $1,000 → $5,000 gives 197 → 195 claims while the expected result falls $385 → $207.
   - A bigger ladder seed gives fewer but larger claims ($13 → $26 average fill).
4. **Seeds are recoverable on average, not in a crash.**
   - Expected seed leakage is small: $99 / $179 / $560 for the three setups below, 2–3% of peak seeds.
   - But a pool seeded below 50% holds its entire deposit as YES tokens. If the price crashes through the barrier and an outsider re-prices the pool before our keeper does, that rung's seed is essentially all lost (the profit of re-pricing to about 1 equals D for every P0 < ½).
   - On 10 Oct 2025 the realised loss on deep weekend rungs was 13× the benchmark.
   - So "recoverable" holds only if our keeper wins the race in a crash, and the size of each seed is the size of that bet.
5. **A new hard cap: at most $5K of seed per rung.**
   - A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation.
6. **Sunk costs still dominate.** They are about $1.6K–$2.3K (Hermes + RPC $1,400, rent $3.84 per market, promo credits). Below Target size the expected all-in result is negative even though the vault itself makes money.

**Three launch setups along the capital-vs-traction frontier** (cells are realistic / caps, or one value where demand does not matter)

| | **Recoverable-first** | **Balanced** | **Traction** |
|---|---|---|---|
| What it is | Hit Board + small Phoenix cover, Starter reserve | the same shape with ETH, Lean reserve | the plan's Target grid, its own $1K seeds, no 5 × V cap |
| Markets over the period | 16 | 28 | 62 |
| **Reserve: at risk** (pays claims) | $3,000 | $8,000 | $25,000 |
| **Seeds in PREDICT's pm-AMM: recoverable, exposed to its contract and single upgrade key** (peak) | $4,000 | $7,000 | $32,000 |
| plus users' premium legs inside the same pools (average) | ≈ $1,400 | ≈ $3,500 | ≈ $10,400 |
| Expected seed leakage (15% LVR + 15% impact + depth allowance) | $99 | $179 | $560 |
| **Expected vault result** | **+$487 / +$609** | **+$1,260 / +$1,680** | **+$3,267 / +$6,411** |
| **1-in-100 month** | −$471 / −$782 | −$769 / −$1,761 | −$3,743 / −$4,839 |
| 1-in-100 month if outsiders win every re-pricing race | −$1,544 / −$1,889 | −$2,853 / −$3,912 | −$10,396 / −$12,255 |
| Expected vault result if outsiders win every race | −$26 / +$83 | +$259 / +$627 | +$776 / +$3,698 |
| **Worst historical weekend, book full** | −$883 (29% of reserve, 20 Jun 2025) | −$2,099 (26%, 4 Apr 2025) | −$2,718 (11%, 4 Apr 2025) |
| same, if outsiders win every race | −$1,271 | −$2,716 | −$3,747 |
| Ruin / chance of losing half the reserve (caps) | 0.00% / 0.00% | 0.00% / 0.00% | 0.00% / 0.00% |
| **Sunk** (Hermes+RPC + rent + promo) | $1,400 + $62 (0.84 SOL) + ≈$150 | $1,400 + $108 (1.46 SOL) + ≈$370 | $1,400 + $238 (3.24 SOL) + ≈$650 |
| **Expected all-in** (vault − sunk) | **−$1,062 / −$984** | **−$507 / −$199** | **+$1,214 / +$4,065** |
| Claims | 189 / 289 | 441 / 718 | 819 / 1,164 |
| Average fill · average price impact paid by users | $17 · 8.9% | $16 · 9.1% | $27 · 7.2% |
| Outside wallets (estimate, at 5–7 claims each) | 27–38 / 41–58 | 63–88 / 103–144 | 117–164 / 166–233 |
| pm-AMM volume, fee-paying | $1.2K / $1.4K | $2.8K / $3.6K | $6.2K / $10.6K |
| pm-AMM volume, fee-free (our keeper's re-anchoring) | ≈ $7.3K | ≈ $12.5K | ≈ $37K |
| DAO fees (equal creator fees come back to us) | $12 / $14 | $28 / $36 | $62 / $106 |
| Gate (ruin < 1%, E ≥ 0 at both demand levels) | passes at every λ tested; break-even λ 0 (0.10–0.13 if m is 20% too low; worst fold 0.18) | same (0.06–0.08; worst fold 0.13) | same (0.00–0.02) |

**How to read the money**
- **Recoverable:** the seeds, all but the expected leakage, come back at each final lock as tokens that are redeemed to USDC. Any reserve not backing open claims also comes back.
- **At risk:** the reserve pays claims. It is expected to return with a profit, but a bad month costs the "1-in-100" line. In a crash weekend where our keeper loses the re-pricing races, the seeds of every rung the price crashes through are also at risk (the "outsiders win" lines).
- **Exposed to the pm-AMM program:** every seed dollar plus the users' premium legs sit in PREDICT's unaudited program, which one key can upgrade. If that key misbehaves, the loss is this whole amount, independent of anything modelled here.
- **Sunk:** never comes back.

**Recommendation**
- **Launch on 27 Nov with Recoverable-first:**
  - weekend cover: BTC and SOL down, one rung each at k 1.6 (about 4.5% odds), $1,000 seed each; the impact rule then limits weekend cover to about $25;
  - Hit Board: 8 year-end ladder rungs on BTC and SOL, both directions, at k 0.45 and 0.9 (about 13–30% odds), $250 seed each;
  - reserve $3,000, split cover ≤ 30% / ladder ≤ 70%;
  - λ 0.30 published, no 5 × pool-value cap;
  - total money in: $7,000 recoverable-or-at-risk plus about $1.6K sunk.
- **Move to Balanced** (+$5K reserve, +$3K seeds, adds ETH) after the first weekend, if it lands inside calibration with vault P&L ≥ 0 and measured leakage ≤ 15% of the benchmark. This is the PLAN's scaling rule. It is also the smallest setup whose estimated outside wallets clear the bounty's 50-wallet line.
- **Go to Traction only if** you accept $32K parked in the single-key program and a 1-in-100 month of −$3.7K to −$4.8K (−$10K to −$12K if our keeper loses races in a crash). It is the only setup with a positive expected all-in result.
- **In every setup:** keep each rung ≤ $5K, hold keeper dry powder to re-price a crashed rung (§1.4), and stop re-seeding if measured leakage exceeds 15%.

## 1. Findings in detail

### 1.1 The corrected pool value, and why v1's leakage was ten times too high

- **Deposit rule.** `deposit_liquidity` sizes L₀ so the larger reserve equals the deposit (INTERFACE.md §6.5): L_eff = D / max(c_x, c_y). The pool value is V0 = L_eff·φ(u), so V0/D = φ(u)/(uP + φ(u) − u) for P ≤ ½.
- **What happens to the rest.** It is LP excess NO (or YES) owed back to us, so the LP holds exactly D pairs.
- **Where it is pinned:** INTERFACE's depth table; the replica's export (`out/pmamm_exact.json` → `depth`, V/D within 2·10⁻⁶); the on-chain first-deposit golden vector (L₀ within 10⁻⁶, YES reserve = deposit, excess NO within 200 base units of 964,374,124).
- **Effect on the benchmark.** v1 charged 15% of Σ seed/2: $3,600 / $8,000 / $31,000. The corrected Σ V0/2 is $288 / $790 / $3,051.
- **The verdict reverses** (plan as written, 15% leakage):

| Tier | v1 break-even λ, caps / realistic | v2 E[vault] at λ 0.30 | v2 1-in-100 | v2 break-even λ (m 20% too low; worst fold) |
|---|---|---|---|---|
| Starter | 0.40 / 0.47 (FAIL) | +$322 / +$415 | −$383 / −$351 | 0 (0.02; 0.12) |
| Lean | 0.20 / 0.28 | +$758 / +$1,244 | −$637 / −$784 | 0 (0.01; 0.08) |
| Target | 0.30 / 0.50 (FAIL) | +$1,964 / +$4,527 | −$2,846 / −$5,073 | 0 (0.05; 0.12) |

- **Why break-even λ is 0:**
  - out of sample, payouts are 0.79–0.84 of the fair premium on the plan grids (0.91–0.94 on the Hit Board grids);
  - the on-chain m ≥ 1 floor adds margin;
  - leakage is now small.
- **At 30% leakage** every final config passes at the lowest λ tested (0.15), except two seed-heavy Hit Board configs ($2,500/$1,000 seeds needs λ 0.25 at 15% and fails at 30%; Hit-Board-only at $1,000 needs λ 0.20 at 30%).

### 1.2 The plan's seeds cannot sell Phoenix cover; the 5 × pool-value cap throws away claims

- **Depth now comes from the real curve.** A claim's 2X YES costs L·(g(u + 2X/L) − g(u)), matching all 3,024 replica quotes within 10⁻⁵ for X ≥ $10. A fill is cut to the largest X with average impact ≤ 10%, and refused below $10.
- **Seed needed at seeding** so a claim of X fills within 10% average impact (fee excluded). Depth falls with √(time left), so the fill limit halves by the last quarter of the window.

| odds | X = $10 | $25 | $50 | $100 | $250 |
|---|---|---|---|---|---|
| 2% | $527 | $1,316 | $2,633 | $5,265 | $13,164 |
| 5% | $361 | $903 | $1,807 | $3,614 | $9,034 |
| 10% | $244 | $611 | $1,221 | $2,442 | $6,105 |
| 20% | $139 | $346 | $693 | $1,385 | $3,463 |
| 35% | $67 | $168 | $335 | $671 | $1,677 |

- **Starter's weekend rungs** sit at 1.6–4.5% odds with $350 each. Weekend claims: 1.2 realistic / 5.8 caps; with half seeds, 0.0. Lean's $500 weekend rungs sell about 52 a month; with half seeds, 0.6.
- **The 5 × V cap.** Removing it changes claims and E[vault] as follows:

| Tier | Claims with the cap | Claims without | E[vault] with → without |
|---|---|---|---|
| Starter | 77 / 95 | 114 / 134 | +$322 → +$422 |
| Lean | 201 / 337 | 389 / 399 | +$758 → +$1,503 |
| Target | 499 / 964 | 819 / 1,164 | +$1,964 → +$3,267 |

After the F7 anchor floor, the per-claim impact limit protects users. Pool value does not measure how much cover a rung can safely carry.

### 1.3 Seeds versus traction: the reserve is the binding constraint

Starter grid, first come first served, sweep on 1,200 paths. Each cell: realistic claims, E[vault], average fill, 1-in-100 at caps.

| weekend seed \\ ladder seed | $250 | $500 | $1,000 |
|---|---|---|---|
| $500 | 171, +$378, $13, −$683 | 139, +$437, $19, −$861 | 108, +$420, $26, −$928 |
| $1,000 | 197, +$385, $15, −$1,360 | 161, +$439, $21, −$1,355 | 127, +$418, $26, −$1,362 |
| $2,500 | 196, +$344, $20, −$1,465 | 156, +$391, $26, −$1,454 | 124, +$367, $32, −$1,451 |
| $5,000 | 195, +$207, $21, −$1,699 | 155, +$252, $27, −$1,604 | 123, +$228, $34, −$1,610 |

- **Weekend seed.** $500 → $1,000 unlocks weekend cover (about 60 claims a month) and brings in the weekend tail: 1-in-100 doubles. Above $1,000 a weekend seed adds nothing at realistic demand.
- **Ladder seed.** It trades claim count for claim size, because open cover is capped by the reserve.
- **The same holds on every grid** (`grids.*.sweep`). On "Hit Board at 10–35%", weekend seed $1K / $2.5K / $5K gives 201.5 / 201.3 / 201.3 claims and E +$629 / +$582 / +$497.
- **Hit Board rungs at 10–35% odds are capital-efficient because they need small seeds** (a $250 seed fills $10–25 claims), not because v is high. A high v means more LVR per seeded dollar: Σ V0/2 is 17% of seed for 8 rungs at $250, and realised path LVR was 1.14× that.
- **Fewer, deeper rungs** sell fewer claims than the Hit Board shape at the same reserve (154 vs 202); its best config still uses $1,000 / $250.
- **A $25 weekend claim cap** changes little at $1,000 seeds (the impact rule already limits fills to about $25). At $2,500–$5,000 seeds it trims the 1-in-100 at caps by $100–$300.
- **The reserve split** (cover ≤ 30% / ladder ≤ 70%) is what bounds the worst weekend below 30% of the reserve in the recommended setups.

### 1.4 LVR: the benchmark holds on average, but the tail is the whole seed

- **The benchmark is confirmed.** Zero-fee LVR of the dynamic pm-AMM on Gaussian-score dynamics measured 0.494–0.499·V0 (test `test_lvr_benchmark_is_half_v0`).
- **Realised path LVR vs Σ V0/2:** 0.67–0.85 on the plan grids (weekends were calmer than the EWMA expects); 0.94–1.14 on the Hit Board grids (down-ladders in a sample where SOL fell 56%).
- **Crash-through exposure.**
  - Re-pricing a pool from P0 to about 1 earns the arbitrageur ≈ D for every P0 < ½ (1.000·D at 2–10%, 0.999·D at 20–30%): 85× the expected V0/2 at 2% odds, 4× at 30%. The reason: the pool's YES reserve equals the deposit.
  - The touch alone (pool to 50%) exposes 0.14–0.31·D.
  - On 10 Oct 2025, path LVR on Lean's six $500 weekend rungs was $1,218 against a $93 benchmark.
- **Keeper dry powder.** Re-pricing a crashed rung all the way needs extra USDC to mint the NO for the NoToYes swap: 0.8·D at a 2% rung, 1.2·D at 4.5%, 1.8·D at 10%. That money comes back, because the keeper buys YES below fair value.

### 1.5 A $5K seed cap per rung

- A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation.
- The model charges a pm-AMM depth allowance per rung, and every setup below keeps each rung at or below $5K.

### 1.6 Pricing, fees and the self-sandwich floor

- **Premium:** π = X·[2·max(p̄, D*)·max(1, m)·(1+λ) + 2p̄/49] + g. f = 1/49 is the program's exact fee per unit of curve input. The DAO gets 1/98 of the curve input, and our PDA the same.
- **Users pay the price impact times m(1+λ).** It stays in the pools and is ours unless outsiders take it (15% is charged as leakage). In this model thin pools therefore make the vault money at the users' expense: 7–9% average impact in the setups. Demand does not react to price here (§4).
- **The m ≥ 1 floor** is required on-chain (`programs/airbag_rungs/src/logic.rs:115`). Charging the fitted m below 1, as v1 did, lowers the expected result by 20–25% (Recoverable-first $609 → $478; Traction $6,411 → $4,875); every setup still passes.

### 1.7 Weekend cover tail and the reserve split

- **Without a split,** a full weekend book on a crash weekend takes 43–57% of a $3K reserve once weekend seeds are $1K (Starter grid at $1K/$250: −$1,711 on 30 Jan 2026; Hit Board grid: −$1,288 on 4 Apr 2025).
- **With cover ≤ 30%,** the worst historical weekend is −$883 (29%) for Recoverable-first and −$2,099 (26%) for Balanced. If our keeper also loses every race, those are −$1,271 and −$2,716.
- **Frequency:** 8–10% of historical weekends lose money in the recommended setups.

### 1.8 Traction against the plan's targets

- **Claims:** 189 / 441 / 819 realistic, against the honest target of 500–1,000. Only Traction reaches it.
- **Fee-paying pm-AMM volume:** $1.2K–$6.2K realistic ($1.4K–$10.6K at caps), against a target of $10–30K. This is a floor: outside directional traders on Hit Board rungs are not modelled.
- **Fee-free keeper volume** is about 6× larger. It generates no fees; report it separately (INTERFACE §13.1.5).
- **DAO fees:** $12–$62 realistic.

## 2. Tables

### 2.1 Finals (λ 0.30; realistic / caps)

All values are in `out/results_v2.json` → `grids.<grid>.finals.<config>`. Config names read `sW/L|xW/L|b...` = seed per weekend (or weekly) / ladder rung, claim cap per class, reserve split.

| Grid, config | Peak seeds | Claims | E[vault] | 1-in-100 | Σ V0/2 | Path LVR | Worst weekend (15% / 100% leakage) |
|---|---|---|---|---|---|---|---|
| Starter as written (5 × V cap) | $3,000 | 77 / 95 | +$322 / +$415 | −$383 / −$351 | $288 | $194 | −$73 / −$419 |
| Starter, no cap | $3,000 | 114 / 134 | +$422 / +$530 | −$435 / −$565 | $288 | $194 | −$73 / −$419 |
| Starter half seeds, no cap | $1,500 | 100 / 150 | +$300 / +$471 | −$479 / −$508 | $144 | $97 | −$31 / −$210 |
| Starter s500/250 | $3,000 | 171 / 287 | +$386 / +$597 | −$425 / −$570 | $277 | $174 | −$630 / −$901 |
| Starter s1000/250 | $5,000 | 197 / 341 | +$395 / +$642 | −$474 / −$1,350 | $448 | $267 | −$1,711 / −$2,421 |
| Lean as written | $7,000 | 201 / 337 | +$758 / +$1,244 | −$637 / −$784 | $790 | $618 | −$496 / −$1,305 |
| Lean, no cap | $7,000 | 389 / 399 | +$1,503 / +$2,051 | −$1,159 / −$1,137 | $790 | $618 | −$961 / −$1,305 |
| Lean s1000/500 | $10,000 | 419 / 434 | +$1,489 / +$2,013 | −$1,225 / −$1,505 | $1,156 | $906 | −$2,066 / −$2,816 |
| Target as written | $32,000 | 499 / 964 | +$1,964 / +$4,527 | −$2,846 / −$5,073 | $3,051 | $2,593 | −$1,450 / −$2,829 |
| Target, no cap (TRACTION) | $32,000 | 819 / 1,164 | +$3,267 / +$6,411 | −$3,743 / −$4,839 | $3,051 | $2,593 | −$2,718 / −$3,747 |
| Target half seeds, no cap | $16,000 | 730 / 1,601 | +$2,303 / +$6,858 | −$1,917 / −$3,860 | $1,526 | $1,297 | −$1,171 / −$1,635 |
| Fewer deeper s1000/250 | $2,500 | 154 / 335 | +$300 / +$482 | −$458 / −$1,389 | $261 | $175 | −$1,314 / −$1,616 |
| Hit Board 10–35% s1000/250, fcfs | $4,000 | 202 / 222 | +$638 / +$658 | −$455 / −$850 | $546 | $511 | −$1,288 / −$1,599 |
| Hit Board 10–35% s1000/250, split (RECOVERABLE-FIRST) | $4,000 | 189 / 289 | +$487 / +$609 | −$471 / −$782 | $546 | ≈$511 | −$883 / −$1,271 |
| Hit Board only s250 | $2,000 | 179 / 175 | +$679 / +$656 | −$414 / −$495 | $343 | $390 | none (no weekend book) |
| Hit Board + cover (Lean) s1000/250, fcfs | $7,000 | 483 / 569 | +$1,390 / +$1,859 | −$849 / −$1,391 | $903 | $940 | −$2,204 / −$2,716 |
| Hit Board + cover (Lean) s1000/250, split (BALANCED) | $7,000 | 441 / 718 | +$1,260 / +$1,680 | −$769 / −$1,761 | $903 | $940 | −$2,099 / −$2,716 |

- **Hit Board only** ($2K of seeds, no weekend tail) is the cheapest on every money line. It is not recommended because it sells no Phoenix cover, which is the product's Perps leg.
- **Ruin** is 0.00% for every final config.

### 2.2 Sensitivities of the setups

Caps demand, λ 0.30, 3,000 paths. Each cell: E[vault] / 1-in-100 / claims.

| | Recoverable-first | Balanced | Traction |
|---|---|---|---|
| Base (finals, 6,000 paths) | +$609 / −$782 / 289 | +$1,680 / −$1,761 / 718 | +$6,411 / −$4,839 / 1,164 |
| Adverse selection × 3 | +$618 / −$841 / 289 | +$1,691 / −$1,764 / 726 | +$6,445 / −$4,656 / 1,160 |
| Everyone buys the nearest rung | +$654 / −$995 / 268 | +$1,940 / −$2,262 / 695 | +$7,770 / −$9,133 / 1,564 |
| Tickets up to the tier maximum | +$616 / −$792 / 289 | +$1,703 / −$1,715 / 702 | +$6,703 / −$4,110 / 866 |
| No 1 h breaker | +$620 / −$810 / 289 | +$1,715 / −$1,697 / 735 | +$6,424 / −$4,744 / 1,146 |
| No event σ multiplier | +$604 / −$792 / 289 | +$1,650 / −$1,736 / 718 | +$6,330 / −$5,261 / 1,163 |
| Charge fitted m below 1 (v1) | +$478 / −$920 / 288 | +$1,337 / −$2,079 / 717 | +$4,875 / −$6,730 / 1,163 |
| Max impact 5% | +$490 / −$817 / 373 | +$1,196 / −$1,381 / 715 | +$6,116 / −$4,552 / 1,594 |
| SOL $150 (depth allowance) | no change | no change | no change |

- **Traction is sensitive to rung choice:** if buyers pile into the nearest rung, its 1-in-100 nearly doubles. Keep the 25%-of-reserve per-rung cap.
- **A 5% impact limit** adds claims and halves what users overpay (8.7% → 4.8%), at a cost of $120–$480 of expected result.

## 3. Recommended PLAN.md changes

See the separate plan_changes list.

## 4. Method

### 4.1 What changed from v1

- **Pool value:** V0 = D·v(P0), not D (`sim.py:315`).
- **Depth:** L_eff = D/max(c_x, c_y) at seeding, then × √((T − t)/τ0).
- **Fills:** exact UsdcToYes curve, average impact ≤ 10%, class claim cap, ≥ $10.
- **Premium:** π = X·[2·max(p̄, D*)·max(1, m)·(1+λ) + 2p̄/49] + g; DAO and creator each get 1/98 of the curve input.
- **Leakage:**
  - gate view: ℓ·(Σ V0/2 + impact left in pools);
  - risk view: ℓ·(realised LVR + impact), a Bregman sum on each rung's fair-value path. The path is a GBM digital with the rung's EWMA σ̂ and creation smile, on 15-min steps for weekend and weekly rungs and 1 h steps for ladders.
- **pm-AMM depth allowance** for a behaviour reported privately to the pm-AMM maintainers (§1.5).
- **Event σ × 1.7** over the 2 h around each FOMC/CPI print in a claim window (variance add-on, 8 h EWMA).
- **1 h breaker** on.
- **Rent:** 0.039 + 0.0132 SOL per market.
- **Decision variables:** seed per rung class, claim cap per class, reserve split, 5 × V cap on or off.
- **Unchanged from v1:** data, out-of-sample s and m tables (to-Monday for weekend and weekly cover), kNN weekly-block bootstrap, demand model, sales gate, caps, calendar, capacity rule.

### 4.2 Money flows per claim

1. The user pays π.
2. The swap puts δ = 2X·p̄ into the pm-AMM vault and δ/49 in fees: δ/98 to the DAO, δ/98 to our PDA.
3. The vault holds every outcome token of the rung (sole LP plus escrowed YES), so δ returns as pairs at settlement unless outsiders took tokens.
4. U = μ(1+λ)·Σ 2X·max(p̄, D*)·max(1, m) + Σ δ/98 − payouts.
5. Vault = U − ℓ·(Σ V0/2 + impact) − depth allowance − rent.

### 4.3 Validation (16 tests, all passing)

- Pool-value closed form, task and INTERFACE values, replica depth table, first-deposit golden vector.
- All 98 golden swaps (six directions) to the base unit, with the pm-AMM depth bound (reported privately) applied. Accrue vector within 10⁻⁵.
- 3,024 replica claim quotes: within 10⁻⁵ for X ≥ $10 (10⁻⁴ overall); L_eff predicted within 10⁻⁵; fee ≤ δ/49.
- The replica's depth-bound table and a fresh-pool cross-check.
- Impact solver; INTERFACE seed-sizing row ($10.56); impact excess = re-anchoring edge; LVR = 0.5·V0.
- Simulator: cap invariants asserted in the loop, determinism, group sums, money identity, Starter's $3,000 peak seed, benchmark scaling with V not D.
- The v1 suite still passes.

### 4.4 Experiments

- **Seven grids:** the plan's Starter, Lean and Target; fewer deeper rungs; Hit Board at D* 10–35% (ladder k 0.45 and 0.9, about 13–30% at creation) with one weekend rung per asset; Hit Board only; Hit Board + cover on a Lean reserve.
- **Sweep:** 51–72 configs per grid (8 for Hit Board only):
  - weekend or weekly seed $500–$5,000; ladder seed $250–$2,500;
  - weekend claim cap $25 or the tier maximum;
  - reserve split: first come first served, ladder ≤ 50%, or ladder ≤ 70% with cover ≤ 30%;
  - plus the plan configs with and without the 5 × V cap;
  - 1,200 paths at both demand levels.
- **Finals:** the plan configs plus the Pareto frontier (lower peak seed, more realistic claims) of configs passing at λ 0.30, on 6,000 fresh paths, plus 105 historical weekends × 20 draws with the weekend book at caps.
- **Setups:** 7 sensitivities × 3,000 paths.

## 5. What the simulation does not cover

- **Demand ignores price.** Users accept up to 10% impact (7–9% on average) and $16–27 average fills without buying less.
- **Leakage is an input:** 15% for the gate, 100% as the crash stress. No model of bots or keeper latency. Keeper dry powder and priority fees are not modelled.
- **The pm-AMM depth allowance** is charged in full (§1.5). 6015-blocked buys are not modelled.
- **Drawdown breaker:** NAV counts every seed deployed over the period. It rarely binds: ≤ 0.04 rejections per path realistic, 4–8 at caps, against 1,700–2,900 cap rejections.
- **Not modelled:** outside traders on rungs (so fee-paying volume is a floor), sell-backs, event products, the up-barrier escrow shortfall (REVIEW P3), top-ups, re-risking of the margin, the legal memo.
- **Wallet counts** are claims ÷ 5–7 (champion §4.8 target ratio).
- **Data:** Binance stands in for Pyth; 105 weekends; strong down-drift (SOL −56%).
- **Pool price:** the pool sits at the anchor D* at each claim (the keeper re-anchors between claims), as in v1.

## 6. Files

| Path | What |
|---|---|
| `run_v2.py` | entry point |
| `airbag_mc/pmamm.py` | deployed pool mechanics, with the replica's depth-bound table |
| `airbag_mc/sim2.py` | v2 simulator |
| `airbag_mc/metrics2.py`, `airbag_mc/report2.py` | P&L, gate, money view, tables |
| `airbag_mc/config2.py` | grids, sweeps, sources |
| `pmamm_cli/` | Rust CLI with its own `[workspace]` over `crates/airbag_math`'s bit-exact replica |
| `tests/test_v2.py` | 16 self-tests |
| `out/results_v2.json`, `out/tables_v2.md`, `out/pmamm_exact.json` | outputs |

The v1 files and `REPORT.md` are unchanged.
