# Independent verification of Monte Carlo v2 (corrected capital model)

Status 2026-11-20, **[pre-launch]**. This file checks the v2 capital model (`run_v2.py`, `out/results_v2.json`, `out/tables_v2.md`, and the FINDINGS_v2 text in the v2 workflow's final report). I did not import the model's code. All pool maths was rewritten from `spikes/pm-amm/INTERFACE.md` §5–§6 and checked against `spikes/pm-amm/golden.json` and INTERFACE §10. The historical replay is a separate, simpler simulator over the calibration's Binance 1-minute cache (`research/calibration/data/cache/*USDT_1m.npz`, 2024-08-01 → 2026-11-19). The verification scripts were run from a session scratchpad and are not saved in the repo; every formula they use is given below.

## Verdict: **CONFIRMED WITH CORRECTIONS**

The core claims hold:
- pool value per seeded dollar;
- price impact and seed sizing;
- the leakage benchmark is about 10× below v1's;
- the $5K per-rung seed cap;
- the sign and size of Recoverable-first's expected vault result, its 1-in-100 month at gate leakage, and even its worst historical weekend (same date).

One number class is off by much more than 20%. **Every "if outsiders win every re-pricing race" tail row is understated by roughly 1.6–1.9×.** These rows mark the outsiders' take at intermediate fair values (a Bregman sum). When a rung ends in the money, the money we actually lose is close to the whole seed. Expected values are unaffected. Smaller corrections cover keeper dry powder, labels and two sunk-cost omissions.

| # | Check | Result |
|---|---|---|
| 1 | Pool value per seeded dollar vs the deployed program | **CONFIRMED** (4 significant digits) |
| 2 | Price impact of $10/$50/$100 cover at the setups' rungs; seed-sizing table | **CONFIRMED** (all 25 seed cells to the dollar) |
| 3 | Leakage benchmark Σ V0/2 (and v1's Σ seed/2) | **CONFIRMED** (within 5% using the calibration smile; within 26% with plain GBM odds) |
| 4 | Recoverable-first E[vault] by a simpler historical replay | **CONFIRMED** in sign and order of magnitude (+$375 to +$545 realistic, +$520 to +$697 caps vs +$487 / +$609) |
| 5 | Crash tail "if outsiders win every race" | **CORRECTED**: Recoverable-first 1-in-100 month about −$2.5K / −$3.0K, not −$1.5K / −$1.9K; worst weekend about −$2.2K, not −$1.3K |
| 6 | Crash-through, touch exposure, the $5K seed cap | **CONFIRMED**. The dry-powder ratios mix target prices and overstate the extra USDC needed |
| 7 | Sunk-cost arithmetic | **CONFIRMED**, with one labelling fix (rent is listed twice) and two omissions (legal memo, keeper fees) |
| 8 | Recoverable / at risk / sunk / contract-exposed classification | **Mostly correct**. Seeds are "recoverable" only with a qualification the tail rows do not carry. The "premium legs (average)" figure is a period total |
| 9 | Do the recommendations follow? | **Yes**, with the caveats in §9 |

---

## 1. Pool value per seeded dollar: CONFIRMED

**Method.** I re-implemented the first deposit (INTERFACE §6.5): `u = Φ⁻¹(P0)`, `c_y = uP0 + φ(u)`, `c_x = c_y − u`, `L_eff = D / max(c_x, c_y)`, `x = L·c_x`, `y = L·c_y`. Pool value is `V = L·φ(u)`, so `V/D = φ(u)/max(c_x, c_y)`.

| P0 | 1% | 2% | 5% | 10% | 20% | 35% | 50% |
|---|---|---|---|---|---|---|---|
| V/D, mine | 0.01144 | 0.02349 | 0.06192 | 0.13206 | 0.29369 | 0.59659 | 1.0000 |
| INTERFACE §10 depth table (deployed ELF) | 0.0114 | 0.0235 | 0.0619 | 0.1321 | 0.2937 | 0.5966 | 1.0000 |
| model | 1.1% | 2.3% | 6.2% | 13% | 29% | 60% | 100% |

The NO reserves per $1,000 also match: 1.45 / 3.56 / 12.54 / 35.63 / 117.11 / 379.37 / 1,000.

**Golden vector `initialize_market+deposit_liquidity/first/creator`** (1,000 USDC at 1,000 bps, τ = 187,200 s):

| Quantity | Mine | On-chain | Difference |
|---|---|---|---|
| L₀ | 1,739,227.906 | 1,739,227.561 | relative 2.0·10⁻⁷ |
| YES reserve | = deposit | = deposit | exact |
| NO reserve (base units) | 35,625,978 | 35,625,876 | 2.9·10⁻⁶ |
| Excess NO (base units) | 964,374,021 | 964,374,124 | 103 |
| V/D from on-chain reserves | 0.1320634 (closed form) | 0.1320633 | — |

The small differences come from the program's erf-based Φ⁻¹.

**Golden swaps.** I replayed all 34 USDC-in vectors (UsdcToYes/UsdcToNo, committed and simulated) with exact-Φ float maths:
- With no pending accrual, each output is within 1 base unit.
- With pending accrual, the residual is a pm-AMM depth bound (reported privately; REVIEW P1), 3·10⁻⁵ relative at 1 USDC and less above.
- One outlier is a 400-USDC UsdcToNo 600 s before expiry, which hits the program's u = ±6 clamp. It is irrelevant to claims.

**INTERFACE seed-sizing rows.** Eight rows are reproduced within 0.08%, e.g. 5% / $10K / X = $100: $10.561 vs $10.56; 5% / $1K / X = $100: $14.405 vs $14.40.

## 2. Price impact at the recommended rungs: CONFIRMED

**Closed form, used for the tables.** On the curve with L = 1, buying 2X YES moves u to u + 2X/L and costs `L·[y(u + 2X/L) − y(u)]`, where `y(u) = uΦ(u) + φ(u)`. The average impact (fee excluded) is that cost ÷ (2X·P) − 1. This matches the bisection solver to 10⁻⁶.

**Seed needed for ≤ 10% average impact at seeding.** All 25 cells of the model's table are reproduced exactly, e.g. 2% / X = $10: $527; 5% / X = $100: $3,614; 35% / X = $250: $1,677.

**Average impact (fee excluded), pool re-anchored at P.** Each cell gives the impact at seeding / with half the time left / with a quarter left (depth ∝ √time left).

| Rung (setup) | P | Seed | X = $10 | X = $50 | X = $100 | Largest fill ≤ 10% |
|---|---|---|---|---|---|---|
| Weekend k 1.6 (Recoverable-first) | 4.5% | $1,000 | 3.7 / 5.2 / 7.5% | 20 / 29 / 44% | 44 / 67 / 105% | $26 / $19 / $13 |
| same | 3.6% | $1,000 | 4.1 / 5.8 / 8.3% | 22 / 33 / 50% | 50 / 76 / 122% | $24 / $17 / $12 |
| Weekend k 1.2 (Balanced) | 8–11% | $1,000 | 2.7–2.2% at seeding | 14–11.5% | 31–24% | — |
| Weekend k 1.8 (Balanced) | 2.5–3.6% | $1,000 | 4.7–4.1% at seeding | 26–22% | 60–50% | — |
| Ladder k 0.9 (Hit Board) | 14–22% | $250 | 7.6–4.9% at seeding | 43–26% | 96–56% | $13–20 / $9–14 / $6.5–10 |
| Ladder k 0.45 (Hit Board) | 30–35% | $250 | 3.3–2.6% at seeding | 17–14% | 36–28% | $29–37 / $21–26 / $15–19 |
| Starter weekend as written | 1.5–4.5% | $350 | 17–11% at seeding | 124–68% | 384–174% | **$7.7–9.2** (below the $10 minimum) |

What this confirms:
- "the impact rule limits weekend cover to about $25";
- "Starter's $350 weekend pools cannot fill a $10 claim within 10%";
- "a $250 Hit Board seed fills $10–25 claims".

My replay's sale-weighted averages are $23 at 9.4% impact (weekend) and $18.6 at 10.0% (ladder). The model reports $17 at 8.9% overall.

## 3. Leakage benchmark: CONFIRMED

- **v1's Σ seed/2** over the rungs created in the period: $7,200/2, $16,000/2 and $62,000/2, i.e. $3,600 / $8,000 / $31,000 ✓.
- **Corrected Σ V0/2.** I summed D·v(P0)/2 over the same rungs (4 weekend cycles, 3 weekly, 1 ladder) with two choices of creation odds:

| | Starter | Lean | Target | Recoverable-first | Balanced |
|---|---|---|---|---|---|
| P0 = Φ(−k/s), s from `research/calibration/out/k_tables.json` (ALL rows) | $278 | $790 | $2,906 | $539 | $906 |
| P0 = Φ(−k), plain GBM | $294 | $999 | $3,473 | $678 | $1,399 |
| Model | $288 | $790 | $3,051 | $546 | $903 |

With the smile, every value is within 5% of the model. With plain GBM odds, Lean is +26% and Balanced +55%: the Lean/Balanced weekend rungs at k 1.0–1.2 are sensitive to the smile. Even so, 15% of $1,399 is $210, so the gate conclusion does not change.

v1 overcharged leakage 10–13×, so "about tenfold" holds.

## 4. Simpler historical replay of Recoverable-first: CONFIRMED (sign and order of magnitude)

**Design.** This replay is independent of the model's bootstrap, demand model and calibration tables.

- **Data and volatility:** a 5-minute grid; EWMA σ̂ with a 48 h half-life for weekend rungs and 1,080 h for ladders.
- **Weekend rungs:** 118 weekends (Fri 20:00 → Mon 00:00 UTC) × BTC and SOL down rungs at k = 1.6, $1,000 seed, claims capped at $25.
- **Ladder rungs:** 102 launch Fridays × BTC/SOL × up/down × k ∈ {0.45, 0.9}, $250 seed, 820 h to expiry, 556 h of sales, claims capped at $100. These windows overlap, so the effective sample is about 25 months.
- **Pricing:** the plain GBM digital D* at sale time, m′ = 1 (the on-chain floor), λ = 0.30. The premium loading is 2X·D*(1 + impact)·1.3 plus the δ/98 creator fee.
- **Fills:** exact-curve fills at ≤ 10% impact, refused below $10; the sales gate is 1% ≤ D* ≤ 35%.
- **Payout:** X if the barrier is touched (1-minute lows/highs) after the sale.
- **Demand:** only the timing profiles from `config.py` are used. Volumes are taken from the model (realistic $983 weekend + $2,292 ladder cover; caps $2,958 + $2,373), so the replay re-derives only the per-dollar economics.
- **Leakage:** the LP's realised loss if outsiders re-price the pool to fair value every 5 min (hourly for ladders), with accrual released to us at the old price first, settled on the actual outcome. I also compute the fair-marked Bregman sum.

**Per dollar of cover:**

| | Payout ÷ GBM fair | Margin per $ cover, all / first half / second half | Model margin (uw ÷ cover, realistic) |
|---|---|---|---|
| Weekend | 0.71 | 0.068 / 0.062 / 0.075 | 0.047 |
| Ladder | 0.81 | 0.280 / 0.244 / 0.314 | 0.261 |

**Vault result** (15% gate leakage on Σ V0/2 + impact, minus $61.5 rent):

| | Replay, realistic / caps | Model |
|---|---|---|
| E[vault], product-pooled | +$545 / +$697 | +$487 / +$609 |
| E[vault], month replay (102 months) | +$375 / +$520 | |
| 1-in-100 month (≈ worst of 102 overlapping months) | −$416 / −$690 | −$471 / −$782 |
| E[vault] at λ = 0 | ≈ +$180 (break-even λ = 0) | break-even λ 0 |
| Worst weekend, full $900 book, 15% path leakage | **20 Jun 2025, −$837** | 20 Jun 2025, −$883 |
| same, 100% Bregman leakage | −$1,203 | −$1,271 |
| Share of weekends that lose | 7.6% | 8–10% |
| Bregman LVR on 10 Oct 2025, weekend pair | $698 | $718 |

The model's figures are reproduced closely, and its worst-weekend date matches.

**Leakage means agree.** Realised loss with outsiders taking every race averaged $20 per weekend rung against a V0/2 of $36 (weekends are calmer than the EWMA expects; the model reports 0.67–0.85× on its plan grids). Ladders averaged $52 per rung against $51. The monthly total is $563 against the model's path LVR of $511.

## 5. Crash tail: CORRECTION (off by more than 20%)

The model's risk view and its "outsiders win every race" rows value LVR as a Bregman sum: each outsider trade is marked at the fair value of the next step (`metrics2.py` docstring, FINDINGS §4.1). Averaged over paths this equals the realised loss, as the replay shows: $20 vs $19.5 per weekend rung.

Per path, though, the realised loss is settled on the outcome. When the price crashes through a barrier and stays below it until T, the YES reserve has gone to outsiders and we lose about the whole seed. When the price recovers, we gain. So the realised tail is much fatter than the Bregman tail.

| Historical case | Realised seed loss (settled on outcome) | Bregman (model's measure) |
|---|---|---|
| Any one weekend rung, $1,000 at k 1.6, maximum | $867 | $385 |
| 30 Jan 2026, Recoverable-first's two weekend rungs (both ended in the money) | **$1,483** | $347 |
| 30 Jan 2026, Balanced's four $1,000 weekend rungs (k 1.2 / 1.8) | **$2,990** | $696 |
| 30 Jan 2026, Lean-shape rungs (k 1.0 / 1.6 / 2.2) at $1,000 | $4,346 | $1,108 |
| 10 Oct 2025, RF pair (price recovered by Monday) | −$365 (a gain) | $698 |

**Corrected stress lines for Recoverable-first** (replay, outsiders win every race, settled on outcome):

| | Corrected, realistic / caps | Model |
|---|---|---|
| 1-in-100 month | **≈ −$2,540 / −$2,980** (the three worst months all contain 30 Jan 2026) | −$1,544 / −$1,889 |
| Worst historical weekend | **≈ −$2,220** (30 Jan 2026: $1,483 of seeds plus the book) | −$1,271 (20 Jun 2025) |
| Expected value | −$175 / −$46 | −$26 / +$83 (same order; not distinguishable on about 25 independent months) |

**Hard bounds per weekend** if every weekend rung ends in the money: Σ weekend seeds + the weekend cover cap. That is $2,000 + $900 = $2.9K for Recoverable-first and $4,000 + $2,400 = $6.4K for Balanced.

**Scaled corrections for the other setups.** Balanced's worst weekend if outsiders win becomes about −$5.0K (−$2,716 − $696 + $2,990), not −$2,716. Traction's rows are understated by a similar factor, and it has 8 weekend rungs plus 6 weekly rungs at $1K each.

**What this changes.** Not the gate: it uses expected values at 15% leakage, which stand. It does change the "recoverable" story. In a crash that ends in the money, a weekend rung whose re-pricing race we lose costs roughly 0.85–1.0 of its seed. The FINDINGS prose says this ("the size of each seed is the size of that bet"), but its tables do not.

## 6. Crash-through, touch exposure, keeper dry powder, the $5K seed cap: CONFIRMED with one correction

**Jump to about 1.** An arbitrageur re-pricing a fresh pool from P0 to 0.9999 earns 0.99999·D at every P0 from 2% to 30%. That is 85× V0/2 at 2%, 36× at 4.5%, 15× at 10% and 4.1× at 30% ✓.

**Touch alone (pool to 50%).** The exposure is 0.31·D at 2%, 0.27 at 4.5%, 0.22 at 10%, 0.14 at 20% and 0.075 at 30%. The model's "0.14–0.31·D" covers 2–20%; ladder rungs at k 0.45 sit lower.

**Keeper dry powder (correction).** The NO needed to re-price a crashed rung depends on the target price:

| Target price | P0 = 2% | 4.5% | 10% | 20% | 30% |
|---|---|---|---|---|---|
| 95% | 0.80·D | 0.96·D | 1.22·D | 1.63·D | 2.06·D |
| 99% | 1.13·D | 1.35·D | 1.72·D | 2.33·D | 2.99·D |

- **The model's ratios mix targets.** Its "0.8·D at 2%, 1.2·D at 4.5%, 1.8·D at 10%" uses 95% for the first value and about 99% for the last. Re-pricing to 95% already captures 98–99% of the value.
- **We already hold most of that NO.** The LP's excess NO is 0.996 / 0.989 / 0.964 / 0.883 / 0.734·D at 2 / 4.5 / 10 / 20 / 30%. `docs/ARCHITECTURE.md` (`claim_residuals`: "pulls released residuals and excess into inventory (re-anchoring stock)") makes it re-anchoring stock. It alone re-prices a weekend rung to 95%, so **no fresh USDC is needed for weekend rungs to reach 95%**.
- **Ladder rungs at 20–30% need extra USDC.** They need 0.75–1.33·D, which is $190–$330 per $250 rung.
- **None of this is in "total money in: $7,000".** Budget it explicitly. It is recoverable, but it sits inside the pm-AMM while deployed.

**The $5K seed cap.** A pm-AMM behaviour that matters for deep pools has been reported privately to the pm-AMM maintainers. Details are withheld until they have responded. Airbag caps each rung's seed at $5K as a mitigation. The model's per-rung allowance for it was re-derived independently and matches, so the ≤ $5K per-rung cap is supported.

## 7. Sunk-cost arithmetic: CONFIRMED (label fix and omissions)

- **Rent:** (0.039 + 0.0132) SOL × $73.64 = $3.844 per market. For 16 / 28 / 62 markets that is **$61.50 / $107.63 / $238.33** ✓. INTERFACE §2.4 measures 0.03917 SOL, which adds $0.01 per market.
- **Hermes + RPC:** ($500 + $200) × 2 months = **$1,400** ✓. The rates come from PLAN; two billing months is the model's assumption.
- **Promo credits:** min($5, premium) on 20% of claims, giving $149 realistic and $193 at caps for Recoverable-first ✓. The PLAN budget is ≤ $1K.
- **All-in:** +$487 − $1,400 − $149 = **−$1,062** ✓ (Balanced −$507, Traction +$1,214 ✓).
- **Label fix:** rent is already deducted inside "expected vault result" (vault = U − leakage − depth allowance − rent). The FINDINGS row "Sunk: $1,400 + $62 + ≈$150" followed by "Expected all-in (vault − sunk)" therefore does not reproduce: 487 − 1,612 = −1,125. State that all-in is vault − Hermes/RPC − promo, with rent inside the vault result.
- **Omissions:**
  1. The legal memo. P0_STATUS recommends making it a hard gate before public mainnet sales, so its cost belongs in sunk once quoted.
  2. Keeper transaction and priority fees: the vol sampler every 60 s alone is about 50K signatures over the period, roughly 0.25 SOL or $19, plus re-anchoring, Pyth posts and proofs. These are tens of dollars, not material.

## 8. Money classification

| Pot | Model's class | Assessment |
|---|---|---|
| Reserve ($3K / $8K / $25K) | at risk | ✓ Also sits in our own unaudited `airbag_vault` program (Squads upgrade key). Say so next to the pm-AMM line. |
| Pool seeds (peak $4K / $7K / $32K) | recoverable, pm-AMM-exposed | Recoverable **in expectation** ✓ (expected leakage $99 / $179 / $560). Not recoverable for any rung that ends in the money after outsiders re-price it, and §5 shows the tables understate this. Traction's $32K peak counts seeds live until T + 1 h (`sim2.py` `SETTLE_DELAY_SLOTS`), so the weekly/weekend roll overlaps for an hour; the steady state is $26K. That is conservative, not an error. |
| Premium legs Σδ (≈ $1,400) | "users' premium legs inside the same pools (average)" | Economically ours. Correctly pm-AMM-exposed. But $1,387 is the **period-cumulative** Σδ at caps ($1,183 realistic), not an average balance. Relabel. |
| Keeper re-pricing stock / dry powder | not listed | Add: recoverable, pm-AMM-exposed while deployed (§6). |
| Hermes/RPC, rent, promo | sunk | ✓ Add the legal memo once quoted. |

## 9. Do the recommendations follow from the evidence?

**These follow:**
- **Withdraw "halve the seeds".** Half seeds cannot fill a $10 claim (§2).
- **≤ $5K per rung** (§6).
- **Keep λ 0.30, and charge m = max(1, m_fit).** Charging m below 1 cuts E by 21% (RF, caps) to 24% (Traction), as stated.
- **Launch Recoverable-first, then Balanced after one in-calibration weekend.** This is the PLAN's scaling rule, and Recoverable-first has the least capital at risk.
- **Reserve split, cover ≤ 30%.** It costs $151 of E (realistic) but cuts the worst weekend from 43% to 29% of the reserve.

**These follow with caveats:**
1. **"Delete the 5 × V cap."** It raises claims and E as stated, but it worsens the 1-in-100 at caps for Starter (−$351 → −$565) and Lean (−$784 → −$1,137). The plan change should say so.
2. **"Recoverable" and the stress rows** need the §5 correction. The worst historical weekend if outsiders win is about −$2.2K for Recoverable-first and about −$5K for Balanced.
3. **Keeper capture.** The 15% gate assumes our keeper wins 85% of races. Re-anchoring is band-checked to a verified Pyth print, which lands 2–4 s after publication (P0_STATUS §4 row 8), while outsiders can act on CEX prices. In a fast crash the outsiders-win case is the relevant one. Worth testing, beyond the model: an automatic `withdraw_liquidity` once a weekend rung leaves the sales gate. This is consistent with PLAN's "automatic withdraw_liquidity" rule, and payouts never touch the pool. If the rung later ends in the money, the realised loss is cut to D·(1 − c_x(P_w)/c_x(P0)), where P_w is the price at withdrawal: about 0.64·D at a 35% gate for a 4.5% rung, against about 0.87–1.0·D without it.
4. **Demand ignores price.** At these prices the user's expected return is strongly negative: in the model's Recoverable-first realistic run, payouts are $970 against premiums of $1,627, so users get back 0.60; my replay with GBM pricing gives 0.50–0.56. The traction counts (189 / 441 / 819) and the 50-wallet line rest on demand not reacting to that.
5. **Timing.** The claim counts cover sales to 21 Dec. At the 5 Dec submission deadline only the first weekend and about 8 days of Hit Board sales will exist. PLAN keeps the traction loop running through judging on 19 Dec.

## 10. Recommended PLAN.md changes (beyond v2's list)

1. **Launch gate, crash stress.** Settle the crash stress on outcomes, not fair-marked LVR. "The worst historical weekend with outsiders winning every race, counting the full seed of every rung that ends in the money, must stay inside reserve + seeds." Report Recoverable-first's stress as about −$2.2K for the worst weekend and about −$2.5K / −$3.0K for the 1-in-100 month (realistic / caps), and Balanced's as about −$5K for the worst weekend.
2. **Comes back / At risk.** "Seeds come back in expectation. A rung that ends in the money after outsiders re-price it loses 0.85–1.0 of its seed, and on 30 Jan 2026 both Recoverable-first weekend rungs would have."
3. **Keeper stock.**
   - Re-price crashed rungs from the LP excess NO pulled by `claim_residuals`. That covers weekend rungs to 95%.
   - Budget extra USDC only for ladder rungs at 20–35% (0.75–1.33·D) and list it as recoverable, pm-AMM-exposed capital.
   - Use one consistent target: 95% captures ≥ 98% of the value.
4. **Sunk.**
   - Define all-in as vault − (Hermes + RPC) − promo, with rent inside the vault result.
   - Add the legal memo once it is quoted, and keeper fees (tens of dollars).
5. **Exposure line.** "pm-AMM: peak seeds + Σ premium legs over the period (an upper bound) + deployed keeper stock. Our own vault program: the reserve."
6. **Caps.** When the 5 × V cap is deleted, note that the 1-in-100 at caps worsens by $214–$353 at Starter and Lean.
7. **Candidate mitigation to simulate before launch.** Automatic partial or full `withdraw_liquidity` when a weekend rung leaves the sales gate.

## 11. Evidence index

- Pool maths: INTERFACE §2.4, §5, §6.2–6.5, §10 (depth, seed-sizing and CU tables); `golden.json` vectors `initialize_market+deposit_liquidity/first/creator`, `swap/*` and `quote_grid/*`.
- The $5K seed cap: `crates/airbag_math/REVIEW.md` P1.
- Rent: `docs/REVIEW-programs.md` O7.
- Excess as re-anchoring stock: `docs/ARCHITECTURE.md` (`claim_residuals` row of the lifecycle table).
- Model outputs: `out/results_v2.json` → `setups.recoverable_first`, `grids.hitboard.finals["s1000/250|x25/100|bcover=0.3/ladder=0.7"]`; `out/tables_v2.md`.
- Model definitions read, not imported: `airbag_mc/config.py`, `config2.py`, `metrics2.py` (docstring and money identity), `sim2.py` (`peak_seed_usd`, promo cost).
- Calibration smile and m: `research/calibration/out/k_tables.json`.
- Price data: `research/calibration/data/cache/{BTC,SOL}USDT_1m.npz`, Binance spot, as in the model.
