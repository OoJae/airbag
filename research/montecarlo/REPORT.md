# Airbag vault Monte Carlo: launch gate for Starter, Lean and Target

Reproduce: `python3 -I run.py` in `research/montecarlo/`.
- One process, about 1 hour on this machine. `--selftest` runs 12 tests, all passing.
- `--quick` takes about 3 minutes and writes to `out/quick/`, so it never overwrites the full run.
- `--report-only` rebuilds the verdict block and `out/tables.md` from an existing `out/results.json` without simulating.
- Do not run two copies at once: two overlapping runs exhausted memory and macOS stopped them silently.
- Outputs:
  - `out/results.json`: every number below; its top-level `verdict` block holds the gate result and the dollar figures per tier;
  - `out/tables.md`: generated tables, opening with the verdict summary;
  - `out/checks.json`: pricing and path checks without demand.
- Inputs: the calibration's verified Binance 1-minute caches and code, read-only.
- Every result is out of sample. Each simulated month is built from historical weeks in one half of the two-year sample (split 2025-11-10) and priced with tables fitted on the other half.

## Summary for the owner

**What was tested.** Your rule is "capital must be recoverable". Airbag needs two pots of your money, and both are meant to come back:
- the **reserve**, which pays claims (Starter $3,000);
- the **pool seeds**, which fund the pm-AMM markets every claim trades through (Starter $3,000).

The live period is four weekends from Friday 27 November 2026, with Hit Board claims running to 31 December. I replayed it 10,000 times per tier and demand level. Each replay uses real BTC, SOL and ETH minute prices from 2024–2026, with buyers arriving, the plan's prices, caps and breakers applied, and every dollar counted.
- "Full demand" means buyers always fill the caps.
- "Expected demand" is our honest guess: about 115 claims on Starter.

**What can eat the money, biggest first**
1. **Outside bots trading against our pools ("leakage").**
   - When the price moves, a pool's odds go stale, and whoever corrects them first keeps the gap.
   - If our keeper always corrects first, this costs nothing. If outsiders always win, a pm-AMM pool loses about half its seed over its life (the "V0/2 benchmark").
   - The plan's gate allows outsiders up to 15% of that benchmark.
   - Weekend markets are rebuilt and reseeded every weekend, so this cost repeats four times.
   - **This, not claim payouts, decides the verdict.**
2. **A crash weekend while the book is full.**
   - On average premiums more than cover payouts: out of sample, payouts were 0.75–0.83 of the fair premium.
   - But the worst weekend in the data, 30 Jan – 2 Feb 2026 (BTC −10%, SOL −18.5%, a steady slide), would take 93% of Starter's reserve if all of it sat in weekend cover.
3. **Sunk costs that never come back.**
   - Market rent: 0.039 SOL per market (Starter 20 markets, about $57).
   - The price-data and RPC plans: about $1,400 for two months.
   - Promo credits: about $100 (Starter) to $900 (Target).

**Verdict for the plan's gate.** The gate is: ruin under 1% at full demand, outsiders take at most 15% of the benchmark, and an expected vault result of at least $0. λ is the published margin over our touch odds.

| Tier | Money in as written | Plan as written | With half the pool seeds |
|---|---|---|---|
| Starter | $6,000 | **FAIL**: needs λ of 0.40–0.51 | **PASS** from λ 0.15; λ 0.20 holds in both halves of the data |
| Lean | $15,000 | **PASS** only at λ 0.30; the 2024–25 half loses money | **PASS** from λ 0.10; 0.15 in both halves |
| Target | $51,000 | **FAIL**: needs λ of 0.30–0.52 | **PASS** at λ 0.30, in both halves |

- Ruin (losing the whole reserve) was 0.00% in every tier at 15% leakage, at every λ, with the plan's seeds or half of them. The full reserve means the vault never owes more than it holds.
- At 30% leakage ruin stays below 1% (at most 0.32%, Starter as written). At 50% it reaches 1.6–2.7% for Starter and 0.9–1.0% for Target, because the leaked seeds come on top of payouts.
- If outsiders take nothing, every tier passes even at λ 0.
- If outsiders take 30% of the benchmark (= 15% of the seed, the other reading of "under 15%"), every tier fails at every λ tested, with or without halving the seeds.

**In dollars.** Recommended setup: half seeds, λ 0.30, outsiders take 15%. Each cell is full demand / expected demand.

| | Starter | Lean | Target |
|---|---|---|---|
| Money in (reserve + half seeds) | $4,500 | $11,500 | $38,000 |
| Expected vault result | +$200 / +$133 | +$851 / +$542 | +$2,635 / +$502 |
| Bad month (1 in 100) | −$1,594 / −$1,338 | −$2,874 / −$2,587 | −$11,119 / −$8,799 |
| Chance of losing at least half the reserve | 1.3% / 0.4% | 0.3% / 0.0% | 0.8% / 0.03% |
| Sunk on top (data, RPC, promo) | about $1,500 | about $1,650 | about $2,000–2,300 |
| Expected result after sunk costs | −$1,315 / −$1,366 | −$826 / −$1,096 | +$315 / −$1,483 |
| Worst historical weekend, book full (a) | −$2,782 (93% of reserve) | −$5,261 (66%) | −$6,761 (27%) |
| Worst historical week at launch (b) | −$2,237 | −$4,392 | −$17,106 |

(a) Plan seeds, λ 0.20. Weekend cover only, filled to the caps, before fixed costs.
(b) Plan seeds, λ 0.20, 15% leakage. The week of 30 Jan – 6 Feb 2026, which also holds the worst 24-hour drop.

**Plain answer.**
- If outsiders take no more than about 15% of the benchmark, and you halve the seeds and fix weekend pricing, expect the reserve and seeds back with a small profit (Starter +$130–200), minus about $1,500 of sunk costs.
- One bad month in a hundred costs about half of Starter's reserve. The worst weekend in two years would cost almost all of it if the book were full of weekend cover.
- If outsiders take much more, the seeds bleed: at 30% of the benchmark every tier loses money at every margin tested.
- Leakage cannot be measured offline. It has to be measured live from the first weekend.

**What to change before putting money in**
1. Halve the pool seeds: Starter $1,500, Lean $3,500, Target $13,000.
2. Price weekend and weekly cover with tables fitted on windows that end Monday 00:00 (§2.6a). The calibration's weekend tables underprice them 1.5–1.8x.
3. Measure leakage from the first weekend. Stop re-seeding if outsiders take more than about 15% of the benchmark.
4. Publish λ 0.30.
5. Split the reserve between the year-end ladder and weekend cover on purpose, instead of first come, first served.

## 1. Method

### 1.1 Inputs
- **Price data.** Binance spot 1-minute klines for BTCUSDT, SOLUSDT and ETHUSDT, 2024-08-01 → 2026-11-18 23:59 UTC.
  - Read from `research/calibration/data/cache/*.npz` (SHA-256-checked zips, 0 missing minutes).
  - Cache and code hashes are in `results.json` meta.inputs.
- **Reused calibration code** (read-only): the EWMA σ̂, the driftless-GBM close-beyond and touch formulas, window extremes, the k-table fit and the FOMC/CPI print list. The pooled full-sample refit reproduces `calibration/out/k_tables.json` to within 1e-4 (test).
- **Phoenix maintenance margin.** `GET https://perp-api.phoenix.trade/v1/view/exchange/markets`, fetched 2026-11-20 00:36 UTC (slot 471,538,682).
  - maxLeverage: BTC 40, SOL 25, ETH 25. riskFactors.maintenance: 50%.
  - So the maintenance margin is 1.25% (BTC) and 2% (SOL, ETH), matching the red team.
  - The liquidation distance of an L-x long is about 1/L − mm.
- **Plan numbers.** Tiers, caps, gate, fees, rent and opex from PLAN.md. Pool maths from champion.md §4.2 and brief.md §5.1. SOL at $73.64 (last close in the data) converts rent to dollars.

### 1.2 Live period and rungs
- **Calendar.**
  - Launch Friday 2026-11-27 20:00 UTC; weekends run Friday 20:00 → Monday 00:00.
  - Sales stop Monday 2026-12-21 00:00.
  - Ladder claims expire 2027-01-01 00:00 UTC. December's month-end is the year-end.
- **Rung counts** follow PLAN.md. **Barrier placement** is ours: k EWMA sigmas from spot when the rung is created.

| Tier | Weekend (×4 weekends) | Weekly (×3) | Year-end ladder | Markets | Seed per rung |
|---|---|---|---|---|---|
| Starter | BTC, SOL: 2 down (k 1.5, 2.2) | – | BTC 2 down + 2 up (k 0.8, 1.6) | 20 | $350 weekend / $400 ladder |
| Lean | BTC, SOL: 3 down (k 1.0, 1.6, 2.2) | – | BTC, SOL 2 + 2 | 32 | $500 |
| Target | + ETH 2 down | BTC, SOL 3 down | + ETH 2 + 2 | 62 | $1,000 |

### 1.3 Price paths
- **Construction.** Each path chains five historical weeks, each running Friday 20:00 to Friday 20:00 UTC.
  - BTC, SOL and ETH always come from the same week.
  - Minute wicks are kept, and the prices are rescaled so each path is continuous.
- **Regime persistence.** Each next week is drawn from the 8 weeks whose starting volatility (48h and 45d EWMA, averaged over the three assets) is closest to where the previous week ended. So calm and stormy regimes persist.
- **Out of sample.** 5,000 paths use Nov 2024 – Nov 2025 weeks priced with Nov 2025 – Nov 2026 tables, and 5,000 the reverse.
- **Check against real weeks.** BTC's 34-day log-return spread is 0.137 on these paths vs 0.135 on real consecutive weeks. Ladder loss ratios are 0.85 / 0.94 vs 0.86 / 1.04 (down / up).

### 1.4 Demand
These are assumptions: no users exist yet. Each is stress-tested.
- **Cover.**
  - Leveraged longs arrive at 1.0 / 0.8 / 0.4 requests per hour (BTC / SOL / ETH) while cover is on sale.
  - Leverage is log-uniform on 3–10x.
  - Each buyer wants a barrier at liquidation (1/L − mm) less a 1–1.5% buffer. They take the deepest sellable rung that is no deeper than that level and within 5 points of it.
- **Hit Board.** 0.6 / 0.3 / 0.15 calls per hour per asset, split evenly between directions, uniform over sellable ladder rungs.
- **Sizes and promo.** Cover sizes are log-uniform on $10–$100. 20% of claims use a $5 promo credit (cover ≤ $50; budget ≤ $1,000).
- **Timing.** Demand is front-loaded when a window opens. It also rises after drops: × e^{0.5·max(0, drop/σ̂_1h − 1)} × min(3, (σ̂_2h/σ̂_48h)^0.5).
- **Levels.** Expected demand uses these rates; full demand multiplies them by 5 so the caps bind.

### 1.5 Pricing and sales rules
From PLAN.md "Price" and "Vault".
- **Premium.** π = X·[2p̄·m·(1+λ) + 2p̄·f + e] + g, with f = 2%, e = 0 (no event product in these grids) and g = $0.10 passed to provers.
- **Average fill.** p̄ = D*·(1 + aX), where a = φ(u)²/(V(1−P)P) is the pm-AMM price impact.
  - This gives 2.2% for $100 at 5% odds on a $1,030 pool, matching champion §4.2 ("about 2%").
  - Pool value: V(t) = V0·√((T−t)/(T−t0))·φ(u_t)/φ(u_0).
- **Anchor.** D* = D(σ̂·s(k)·√τ).
  - s and m come from the other half's pooled tables, keyed by class × horizon × direction × k bucket and interpolated in log-horizon.
  - The nearest horizon must have its own fitted bucket (at least 10 touches and 10 closes); otherwise the claim is refused.
  - Weekend and weekly claims use the to-Monday tables (§2.6a).
- **Sales conditions.** Sell only while all of these hold:
  - 1% ≤ D* ≤ 35%;
  - at least 10 minutes remain;
  - k is between 0.25 and 2.33;
  - not within 5 minutes of a scheduled print;
  - no 5-minute breaker has tripped. A breaker trips when |5-min return| > 4σ̂ and pauses that asset for 30 minutes.
- **Fills.** Fills shrink to the cap if at least $10 remains, and are limited so the average price impact stays at or below 10%.
- **Caps.**
  - Total open cover ≤ reserve.
  - Per rung ≤ min(25% of reserve, 5 × pool value).
  - Per asset and direction ≤ 60% of reserve.
  - Payouts above 10% of NAV within 24 hours pause sales.

### 1.6 Accounting
- **Vault result** = premiums − the DAO's 1% fee − payouts − leakage × (Σ V0/2 + price impact left in pools) − rent.
- **All-in result** = vault result − $1,400 opex − promo credits.
- **Capacity** = min(tier reserve, reserve − payouts + premium pool legs returned at settlement).
  - The margin is booked but not re-risked during the live period.
  - So λ and m errors are applied exactly after the simulation.
- **Risk measures.**
  - VaR99 = minus the 1st percentile; ES99 = mean of the worst 1%.
  - Ruin = probability the loss reaches the whole reserve.
- The expected vault result is linear in λ, so break-even λ is solved exactly.

### 1.7 Validation
`run.py --selftest` runs 12 tests, all passing. They check:
- the inverse normal;
- the close formula against the calibration;
- impact against the champion example;
- pool-value decay;
- that the touch query equals a brute-force scan across chained blocks;
- that Brownian-bridge minute data reproduce the closed-form touch probability within 6%;
- exact price chaining;
- cap and reserve invariants asserted inside the loop;
- accounting identities;
- determinism;
- the gate verdict: the minimum λ, the exact break-even λ and the summary block;
- the refit against k_tables.json.

## 2. Gate and distributions

### 2.1 Expected vault result by λ
Leakage 15%. Cells are full / expected demand.

| λ | Starter as written | Starter half seeds | Lean as written | Lean half seeds | Target as written | Target half seeds |
|---|---|---|---|---|---|---|
| 0.00 | −$375 / −$408 | −$88 / −$128 | −$558 / −$732 | +$10 / −$193 | −$2,788 / −$3,582 | −$323 / −$1,347 |
| 0.10 | −$281 / −$322 | +$8 / −$41 | −$272 / −$469 | +$291 / +$52 | −$1,848 / −$2,871 | +$663 / −$731 |
| 0.15 | −$234 / −$279 | +$56 / +$3 | −$129 / −$337 | +$431 / +$175 | −$1,378 / −$2,515 | +$1,156 / −$423 |
| 0.20 | −$187 / −$235 | +$104 / +$46 | +$14 / −$206 | +$571 / +$297 | −$908 / −$2,159 | +$1,649 / −$115 |
| 0.30 | −$93 / −$149 | +$200 / +$133 | +$300 / +$57 | +$851 / +$542 | +$33 / −$1,448 | +$2,635 / +$502 |
| Break-even λ (worst data half) | 0.40 / 0.47 (0.51) | 0.09 / 0.15 (0.17) | 0.20 / 0.28 (0.42) | 0.00 / 0.08 (0.12) | 0.30 / 0.50 (0.52) | 0.03 / 0.22 (0.22) |
| Break-even λ if m is 20% too low | 0.75 / 0.84 | 0.37 / 0.43 | 0.49 / 0.60 | 0.25 / 0.35 | 0.62 / 0.88 | 0.29 / 0.52 |

At 15% leakage, P(loss ≥ 50% of reserve) is at most 3.9% (Starter at λ 0) and ruin is 0.00% everywhere. At 30% leakage, ruin is 0.10–0.32% for Starter as written and at most 0.01% elsewhere. At 50% leakage, ruin reaches 1.6–2.7% for Starter, 0.9–1.0% for Target and up to 0.3% for Lean.

### 2.2 Distribution of the vault result
λ 0.30, leakage 15%. Columns: mean · 5th percentile · 1-in-100 · ES99 · worst path · P(loss ≥ 50% of reserve).

| Tier, setup | Full demand | Expected demand |
|---|---|---|
| Starter as written | −$93 · −$1,116 · −$1,859 · −$2,146 · −$2,705 · 2.4% | −$149 · −$1,085 · −$1,683 · −$1,794 · −$2,459 · 1.8% |
| Starter half seeds | +$200 · −$823 · −$1,594 · −$1,948 · −$2,421 · 1.3% | +$133 · −$792 · −$1,338 · −$1,498 · −$2,097 · 0.4% |
| Lean as written | +$300 · −$2,233 · −$3,620 · −$4,254 · −$5,060 · 0.7% | +$57 · −$2,396 · −$3,090 · −$3,507 · −$5,513 · 0.1% |
| Lean half seeds | +$851 · −$1,913 · −$2,874 · −$3,790 · −$4,606 · 0.3% | +$542 · −$1,857 · −$2,587 · −$2,914 · −$3,847 · 0.0% |
| Target as written | +$33 · −$8,262 · −$11,887 · −$15,856 · −$18,462 · 1.0% | −$1,448 · −$8,488 · −$11,785 · −$13,138 · −$16,388 · 0.7% |
| Target half seeds | +$2,635 · −$7,905 · −$11,119 · −$14,095 · −$16,145 · 0.8% | +$502 · −$5,545 · −$8,799 · −$10,178 · −$13,488 · 0.03% |

### 2.3 Volume and where the money is made
Plan as written; full / expected demand.

| Tier | Claims | Cover sold | Premium at λ 0.20 | User pm-AMM USDC | DAO fees | Loss ratio |
|---|---|---|---|---|---|---|
| Starter | 148 / 114 | $5,435 / $4,201 | $1,148 / $1,057 | $1,027 / $953 | $10 / $10 | 0.77 / 0.78 |
| Lean | 291 / 257 | $10,884 / $9,584 | $3,490 / $3,210 | $3,043 / $2,812 | $30 / $28 | 0.75 / 0.79 |
| Target | 1,007 / 824 | $37,846 / $31,045 | $11,481 / $8,684 | $9,799 / $7,336 | $98 / $73 | 0.79 / 0.83 |

- **By product** (full demand; loss ratio vs the fair premium):
  - Starter: ladder 0.80 (73 claims, $2,631 of cover locked to 31 Dec); weekend 0.61 (76 claims across four weekends).
  - Lean: ladder 0.75; weekend 0.68.
  - Target: ladder 0.79; weekly 0.76; weekend 0.85.
- **Ladder by distance** (Starter): loss ratio is 0.65 at D* 20–35%, 0.86 at 10–20%, 1.07 at 5–10% and 1.47 at 2–5%. The thin 30-day tables overprice levels near the price and underprice deep ones.

### 2.4 Sensitivities
Full demand, plan as written, λ 0.20, leakage 15%. Cells are the mean vault result, Starter / Lean / Target.

- **Base: −$187 / +$14 / −$908.** P(loss ≥ 50%) is 2.9% / 0.9% / 1.0%.
- **Charged m wrong:**
  - m × 0.8: −$412 / −$672 / −$3,165;
  - m × 1.2: +$39 / +$700 / +$1,349.
- **Rung choice:**
  - everyone buys the nearest sellable rung: −$216 / −$177 / −$526. P(loss ≥ 50%) rises to 8.3% / 5.3% / 5.4%.
  - everyone buys the deepest rung: −$179 / +$91 / −$165.
- **Adverse selection and breakers:**
  - 3x adverse demand: −$188 / +$28 / −$804;
  - with the 1h breaker added: −$184 / +$14 / −$889;
  - 1h breaker alone: −$185 / +$16 / −$892.
- **Ticket size up to the tier maximum:** −$183 / +$83 / +$144.
- **Ladder capped at 40% of the reserve:** −$146 / −$182 / +$176. P(loss ≥ 50%) rises to 4.4% / 5.5% / 6.9%.
- **Pool seeds:**
  - half: +$107 / +$568 / +$1,683;
  - quarter: +$230 / +$653 / +$2,427. Price impact grows as seeds shrink.
- **Path and table variants:**
  - weekly blocks drawn at random (no regime persistence): −$219 / −$124 / −$1,478;
  - in-sample tables: −$227 / −$297 / −$1,835;
  - calibration weekend tables as specified: −$267 / −$21 / −$1,165;
  - plus neighbouring-horizon fallback: −$270 / −$371 / −$2,025.

### 2.5 Stress and history
Plan as written, λ 0.20. Cells are Starter / Lean / Target.
- **Every historical weekend replayed with only weekend cover, filled to the caps** (105 weekends × 30 demand draws; weekend result only):
  - The worst is 30 Jan 2026: mean −$2,508 / −$4,232 / −$5,523; worst draw −$2,782 / −$5,261 / −$6,659.
  - Target's single worst is 31 Jan 2025 at −$6,761.
  - Next: 31 Jan 2025 and 4 Apr 2025.
  - The 10 Oct 2025 crash came 50 minutes after the Friday open and breakers paused sales, so Starter lost $317 on average.
  - 9.5% / 11.4% / 13.3% of weekends lose money.
- **Worst week first** (2,000 paths each; leakage 15%):
  - 10 Oct 2025 weekend: −$1,278 / −$2,151 / −$6,390;
  - week of 30 Jan 2026: −$2,237 / −$4,392 / −$17,106. 100% / 83% / 100% of paths lose at least half the reserve.
  - worst plus 4 Apr 2025 weekends: −$1,391 / −$2,649 / −$8,773;
  - biggest rally first (17 Jan 2025, SOL +36%): −$113 / −$285 / −$1,142.
  - Ruin was 0% in every stress set.
- **Real five-week stretches** (97 × 20 demand draws; full demand; leakage 15%):
  - mean −$117 / +$194 / −$534;
  - with no leakage: +$431 / +$1,414 / +$4,150;
  - the worst stretch starts 30 Jan 2026: −$2,257 / −$4,390 / −$17,335.

### 2.6 Pricing findings
**(a) Weekend cover must be priced to Monday.**
- Every weekend and weekly claim expires Monday 00:00 UTC.
- Hourly variance relative to weekdays:

| Asset | Fri 20–24 | Sat | Sun 00–12 | Sun 12–20 | Sun 20–24 | Mon 00–04 |
|---|---|---|---|---|---|---|
| BTC | 1.33 | 0.30–0.35 | 0.32 | 0.59 | 1.15 | 1.15 |
| SOL | 1.24 | 0.49–0.55 | 0.51 | 0.97 | 1.32 | 1.43 |
| ETH | 1.06 | 0.38–0.51 | 0.39 | 0.82 | 1.29 | 1.48 |

- The calibration's weekend windows (1h/4h/24h anywhere in the weekend) are mostly calm daytime windows.
- A $1 claim on each weekend rung, bought every 30 minutes of every historical weekend, pays out:
  - with the calibration's weekend tables: 1.53x the fair premium in-sample and 1.79x out of sample (2.5x with 4–24 hours left);
  - with tables fitted on windows ending Monday 00:00: 1.11x in-sample and 1.08x out of sample (0.95–1.25 by hours left).
- In the vault simulation, Starter's weekend loss ratio is 1.40 with the calibration tables vs 0.61 with to-Monday tables.

**(b) Refuse rather than borrow.**
- With half the data, the weekend-52h table fits only k < 1.0 and the 30-day table only k < 1.25–2.0.
- Pricing those claims from a neighbouring horizon's bucket underpriced the deepest weekend cover 1.79x.

**(c) Adverse selection.**
- Weekend claims bought right after a prior-hour drop of more than 2σ pay out 1.25x fair.
- Claims bought in a volatility spike (σ_2h/σ_48h ≥ 1.5) pay out 1.61x.

### 2.7 Demand and capacity findings
- **Leverage.** Share of cover requests that found a sellable rung within 5 points of their liquidation line:
  - Starter: 0% at 3–4x, 6% at 4–6x, 26% at 6–8x, 38% at 8–10x;
  - Lean: 0 / 7 / 31 / 57%;
  - Target (with weekly rungs): 4 / 20 / 47 / 52%.
  - Liquidations at 3–5x sit more than 2.33 EWMA sigmas away over a weekend.
- **Capacity.**
  - Under first come, first served, the ladder opens at launch and takes most of Starter's reserve until 31 Dec.
  - Weekend cover then gets about $700 per weekend.
  - Starter sells about 115–150 claims and about $1K of user pm-AMM volume over the whole live period, against the plan's honest target of 500–1,000 claims and $10–30K.

## 3. What the simulation does not cover
- **Demand is assumed.** No users exist yet: rates, leverage mix, sizes and adverse selection are stress-tested, not measured. Demand does not react to λ.
- **Leakage is an input, not simulated.** There is no model of competing bots. Our own re-anchoring costs (fees on inventory buys, priority fees) are not modelled.
- **Thin history.** Only 105 historical weekends exist. Weekend tail outcomes rest on about 5–10 large-drop weekends, and the bootstrap recombines weeks but cannot invent new crash shapes.
- **Binance is not Pyth.** USDT quotes, no confidence filter, no two-print rule. The calibration found Binance neutral-to-conservative inside the gate.
- **Down-drift.** The two-year sample fell sharply (SOL −56%).
- **Not modelled:**
  - sell-backs;
  - event products;
  - top-ups after losses;
  - re-risking of the margin;
  - the champion's sweep split of creator fees;
  - the legal memo.
- **Simplifications.** A 5-minute clock. Promo credits are valued at λ 0.20.

## 4. Recommended changes to PLAN.md
1. **Gate wording.** Define leakage as a share of the V0/2 benchmark (half of each market's seed, summed over every market created, including each weekend's new markets). Measure it live from the first weekend and stop re-seeding above 15%.
2. **Capital plan.** Halve the pool seeds (Starter $1,500, Lean $3,500, Target $13,000). The 5 × pool-value rung cap already limits claim size, and buyers pay about 2 points more price impact.
3. **Price.** Publish λ = 0.30. With half seeds Starter breaks even from λ 0.09–0.17 and Lean from 0.00–0.12, but Target needs 0.22 at expected demand, which on the tested grid means 0.30. An m that is 20% too low adds 0.25–0.35 to every break-even λ.
4. **Weekend and weekly pricing.** Fit and use to-Monday tables: windows that end Monday 00:00 UTC, bucketed by hours left. The calibration's generic weekend tables underprice these claims 1.5–1.8x.
5. **Refuse, don't borrow.** Refuse a claim when the nearest table horizon has no fitted k bucket, instead of borrowing a neighbouring horizon.
6. **Reserve split.** Give the year-end ladder and weekend cover explicit budgets instead of first come, first served. Load deep ladder levels more or refuse them: ladder claims at D* below 5% paid out 1.1–2.2x the fair premium.
7. **Who it serves.** With the k ≤ 2.33 gate, weekend cover reaches 6–10x positions; 3–5x liquidation lines are out of reach. Say "6–10x holders" in the pitch, or add weekly windows.
8. **Sunk costs and expectations.** Starter's sunk costs are about $1,550: data and RPC $1,400, promo credits about $100–115 and rent about $57. Its expected all-in result is about −$1,300 even when the vault itself is profitable. The worst weekend in two years would take 93% of the reserve if it were full of weekend cover.
9. **Scaling rule.** Add "measured leakage ≤ 15% of the benchmark" to the conditions for moving up a tier.

## 5. Files
- **Code:**
  - `run.py` (single entry point);
  - `airbag_mc/`: `config.py` (every parameter with its source), `hist.py`, `tables.py`, `pricing.py`, `paths.py`, `sim.py`, `metrics.py`, `checks.py`, `report.py`;
  - `tests/test_mc.py`.
- **Outputs:** `out/results.json` (with the top-level `verdict` block), `out/tables.md` (generated), `out/checks.json` (generated).
- **Cache:** `data/cache/fitted_tables.json` (gitignored).
