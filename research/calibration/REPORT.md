# Airbag calibration: how often BTC, SOL and ETH touch a level versus close beyond it

Data: Binance spot 1-minute klines, 2024-11-01 00:00 → 2026-11-18 23:59 UTC (plus a three-month EWMA warm-up from 2024-08-01).
Reproduce: `python3 -I run.py` from this folder. The first run downloads about 100 MB of Binance data and takes about 25 minutes, most of it the slow Bitstamp API. Later runs read the cache and take about 80 seconds.
Every number below comes from `out/key_tables.md` or `out/summary.md`, which `run.py` regenerates. Raw data stays in `data/` (gitignored).

## 0. Answers on one page
1. **Inside the sales gate, 2·D_B is close to honest. The path multiplier is small; the large error is in D_B.**
   - The analysis indexes barriers by k, the number of EWMA sigmas to the barrier: k = |ln(B/S0)| ÷ (σ̂√τ). The gate 1% ≤ D* ≤ 35% is k ≈ 0.4–2.3.
   - Inside the gate, BTC, SOL and ETH pooled give m = touch ÷ (2 × close-beyond) of:

     | Window | m |
     |---|---|
     | 1h | 1.02–1.12 |
     | 4h | 1.01–1.14 |
     | 24h weekday | 0.89–1.22 |
     | 52h weekday | 0.87–1.13 |
     | Weekend 52h | 0.89–1.05 |
     | 7d | 0.92–1.12 |
     | 30d | 0.82–1.02 |

   - Against GBM with a trailing EWMA σ, D_B itself is off in two ways:
     - **Smile.** Realised close-beyond is 0.77–0.90× GBM near the money, 1.5–2.2× at the gate edge, and 3–30× beyond it.
     - **Weekends.** The weekday-dominated EWMA overstates weekend volatility.
   - So the pool anchor needs a smile table s(k, class); the touch loading m on top of it is modest.
2. **The red team's "GBM underprices 24–52h tails by 2–2.7×" comes from assuming constant σ.**
   - Their raw frequencies reproduce within 0.2 pp. Example: SOL 24h −8% touches 6.11% of windows, against their 6.24%.
   - GBM with a 48h-half-life EWMA σ gives 5.26% for that cell, not 2.38%.
   - Large underpricing appears only in calm-regime deep tails (D* < 1%), which the gate refuses. Example: BTC 24h −8% has m 2.03, and touch is 2.5× GBM.
3. **Weekends, the flagship window, are cheaper than planned.**
   - Weekend 52h touch rates are 0.17–0.91× of GBM with EWMA σ; weekday 52h rates are 1.00–1.27×.
   - Without a weekend s table (s ≈ 0.45–0.85), weekend cover would be overpriced 1.4–1.75× and the weekend pool anchor would be mispriced.
4. **FOMC/CPI prints need a volatility multiplier, not a path multiplier.**
   - Over 41 prints, 2h windows touched 1.3–2.5× as often as same-weekday, same-time controls at barriers of 0.5–3% (directions pooled).
   - Event s is ≈ 1.4–2.2 against ≈ 0.9–1.3 for the controls, while m stays ≈ 1.
5. **Out of sample, calibrated prices break even.** s and m are fitted on one year and tested on the other, selling only inside the gate.
   - Pooled loss ratio (payout ÷ premium), BTC/SOL/ETH, down + up: 0.86–1.03 with point m indexed by distance z; 0.89–1.12 with point m indexed by k; 0.62–0.98 with upper-CI m.
   - The pitch rule (2·D_B, s = 1) gives 0.57–1.05.
   - Worst single asset × window × direction: 1.16 (CI 1.02–1.28) with point m.
6. **Adverse selection.** After a 2–3σ move in the hour before purchase, touches run 1.2–1.6× the model. Add a 60-minute sales pause after |1h return| > 2σ̂.
7. **Recommended λ:**
   - 0.25 (range 0.20–0.30) on point s(k) and m(k) tables;
   - 0.05–0.10 on upper-CI m tables;
   - 0.30–0.40 for thin weekend and 30-day cells;
   - for events, the event σ multiplier plus λ 0.30.
8. **Pyth does not serve free 1-minute OHLC history** (404/401 everywhere).
   - Against a two-of-three consensus of Binance, Coinbase and Bitstamp, Binance touches agree within 3% at barriers ≤ 3%.
   - Binance overstates touches only in deep, short-window tails, because of single-venue crash wicks.
   - Binance is therefore a neutral-to-conservative proxy for what is sold.

## 1. Method
### 1.1 Data
- **Binance spot klines.** BTCUSDT, SOLUSDT and ETHUSDT 1m, from data.binance.vision/data/spot/{monthly,daily}/klines/<SYM>/1m/. Each zip is checked against its .CHECKSUM SHA-256.
- **Coverage.** 45 files and 1,209,600 minutes per symbol, with 0 missing, 0 duplicate and 0 inconsistent bars. Spot timestamps switched from ms to µs in 2025; both are handled.
- **Drift.** BTC fell 10.3%, SOL 56.3% and ETH 29.4% over the window. The "pooled" direction (the average of down and up) cancels first-order drift.
- **Cross-venue proxy.**
  - Coinbase Exchange candles: GET api.exchange.coinbase.com/products/<P>/candles?granularity=60, rows [time, low, high, open, close, volume], at most 300 per call, no row for minutes without trades (CDP docs).
  - Bitstamp OHLC: GET www.bitstamp.net/api/v2/ohlc/<pair>/?step=60&limit=1000, limit 1–1000 (Bitstamp API docs).
  - Months: 2025-10 (includes the 10 October 2025 cascade) and 2026-10.

### 1.2 Windows, barriers and touches
- **Start price.** S0 is the open of minute t0, the price when the claim is bought.
- **Down touch:** any 1-minute low ≤ B = S0(1−z) in minutes t0+1 … T−1. **Up touch:** any high ≥ S0(1+z).
  - The first minute is excluded to mimic the 30 s waiting period. Including it changes touch rates by at most 0.24% relative.
- **Close-beyond:** the close of the last minute is ≤ B (down) or ≥ H (up).
- **Distances:** z ∈ {0.5, 1, 2, 3, 5, 6.5, 8, 10, 11.5, 15, 20, 25}%, down, up and pooled.
- **Window types:**

  | Type | Horizons | Grid |
  |---|---|---|
  | all | 1h, 2h, 4h, 24h, 52h, 7d, 30d | starts every 1h (1–4h), 2h (24h, 52h), 6h (7d), 24h (30d) |
  | ordinary | 1h, 2h, 4h, 24h, 52h | no weekend hour (Fri 20:00 → Mon 00:00 UTC) and no event hour (print ± 1h) |
  | weekend | 1h, 4h, 24h inside the weekend; 52h = Fri 20:00 → Mon 00:00 | 107 weekends |
  | event | 2h, 4h, 24h starting 1h before a print | 41 prints |
  | event_control | same weekday and UTC time ±1–4 weeks, not touching any event | 292–309 per asset |

### 1.3 Model side
- **σ̂.** EWMA of 5-minute squared log returns, v_j = (1−a)v_{j−1} + a·r_j²/5, using only returns before t0. An on-chain sampler crank can reproduce it exactly, and the s tables are defined relative to it.
- **Half-life per horizon.** The pipeline keeps the half-life minimising the QLIKE loss of v·h against realised 5-minute variance (Patton 2011):

  | Horizon | 1h | 2h | 4h | 24h | 52h | 7d | 30d |
  |---|---|---|---|---|---|---|---|
  | Half-life | 2h | 4h | 8h | 48h | 48h | 45d | 45d |

  The loss is flat near each optimum.
- **GBM (driftless martingale), v = σ̂√τ.**
  - Down barrier: D_B = Φ(−d2) and P_touch = Φ(−d2) + (S0/B)Φ(−d1), which equals 2D_B − Put(B)/B.
  - Up barrier: P_touch = 2D_H + Call(H)/H.
  - The model values are per-window averages over the same windows.
- **Smile multiplier s.** mean_i D(σ̂_i·s) = empirical close-beyond, solved on the increasing branch.
  - It is weakly identified near the money.
  - For up barriers at long horizons, rates above the model's maximum are flagged s_unattainable (21 cells).

### 1.4 Uncertainty and flags
- **Bootstrap.** Circular block bootstrap on the calendar grid: 30-day blocks (60 days for 30d windows), 2,000 replicates, seed 20261119, 90% percentile CIs.
  - Excluded windows stay on the grid with weight 0.
  - Replicates are shared across assets, so pooled numbers keep cross-asset dependence.
  - Events use a cluster bootstrap over prints, each resampled with its controls.
- **Sample size.** n_windows, n_indep (calendar coverage ÷ window length) and effective touch and close events (probability × n_indep).
- **Flags.** n_indep < 30, fewer than 10 effective events, an unbounded CI for m, or an unsolvable s. 829 of 2,376 cells are reliable.

### 1.5 Conservative values and why not to stack them
The vault is short the touch, so "conservative" means more premium.
- **m_cons** is the upper 90% CI of m.
- **s_cons** is the CI end that raises D* at the cell's median σ̂:
  - the upper end for every down barrier;
  - the lower end for near-the-money up barriers at long horizons, where D_H falls as σ rises (64 cells, 28 reliable).

  tables.json records which end in s_cons_side.
- **Do not stack them.** m and s share the close-beyond count, so they move against each other. A two-sided pool with a biased anchor leaks value to arbitrageurs in one direction or the other.
- **Recommendation.** Anchor at point s, and load the one-sided touch with m_anchor_cons: the upper 90% CI of p_touch ÷ (2 mean D(σ̂ s_point)).

### 1.6 Extra analyses
- **k tables:** each (window, z) pair is one observation, bootstrapped by window.
- **Two-fold out-of-sample backtest:**
  - split at 2025-11-10;
  - sell $1 inside the gate on the held-out half;
  - LR = payout ÷ premium, and break-even λ = LR − 1;
  - rules compared: the pitch, anchor only, anchor × m and anchor × m_cons, each indexed by z and by k.
- **Adverse selection:** touch ÷ GBM split by the standardised return of the hour before purchase.
- **Events:** event vs matched controls, with paired cluster-bootstrap CIs.

### 1.7 Validation
`run.py --selftest` runs 12 tests, all passing. They check:
- Φ against math.erfc: absolute error < 1e-14, relative error < 1e-12;
- the reflection identities;
- the GBM formulas against a 200k-path Brownian-bridge Monte Carlo;
- the EWMA against a plain loop;
- hourly against minute-sliced windows;
- event UTC times, including DST;
- the bootstrap sums against explicit resampling;
- the s solvers against each other;
- a synthetic GBM end to end, where m comes back within 15% of GBM and s within 0.08 of 1.

A re-run from cache gives byte-identical CSV, k, backtest and venue outputs.

## 2. Results
### 2.1 Reproducing quoted numbers
Windows start every hour. Cell: touch · close · m · GBM with EWMA σ̂.

| Check | Quoted | This study | Last 30 days |
|---|---|---|---|
| SOL 24h −8% | 6.24%; pitch GBM 2.38% (σ 70%) | 6.11% · 2.22% · 1.38 · 5.26% | 6.38% |
| SOL 24h −6.5% | 10.71%, 1.26 | 10.55% · 4.16% · 1.27 · 10.02% | 11.37% |
| SOL 52h −11.5% | 6.72% | 6.55% · 2.64% · 1.24 · 5.44% | 5.27% |
| SOL 7d −8% | 42.1%, 0.99 | 41.11% · 20.66% · 0.99 · 46.79% | 59.36% |
| SOL 7d −15% | 15.1% | 14.62% · 6.90% · 1.06 · 16.27% | 18.86% |
| BTC 24h −5% | 5.47%, 1.27 | 5.37% · 2.10% · 1.28 · 4.20% | 11.23% |
| BTC 24h −8% | 1.30%, 2.03 | 1.27% · 0.31% · 2.03 · 0.51% | 1.25% |
| BTC 7d −8% | 16.5%, 1.14 | 15.97% · 6.95% · 1.15 · 20.77% | 23.16% |
| BTC weekend −7% | GBM 3.35%, "~5–7% calibrated" | 4.67% · 1.87% · 1.25 · 6.03% (107 weekends) | – |
| BTC 30d −13% | GBM 37% | 23.23% · 14.74% · 0.79 · 32.17% | 25.81% |
| SOL 1h −1% (demo) | 12.6%/h | 15.90% full period | 12.07% |
| SOL 1h −0.6% | 28.7%; pitch 42.2% | 33.51%; GBM 36.02% | 28.29% |

### 2.2 m by distance z (task format)
Full matrices are in out/summary.md §3–7 and out/touch_freq.csv. Cell: touch · m (90% CI) · s; † = flagged.

**BTC, down**

| z | 24h weekday | Weekend 52h | Weekday 52h | 7d | 30d |
|---|---|---|---|---|---|
| 2% | 37.5% · 1.02 (0.93–1.12) · 1.04 | 29.9% · 0.89 (0.71–1.18) · 0.61 | 53.3% · 1.04 (0.93–1.24) · 0.99 | 71.8% · 1.05 (0.93–1.19) · 0.74 | 85.0% · 1.05† |
| 3% | 21.5% · 1.21 (1.08–1.40) · 1.00 | 19.6% · 0.95 (0.75–1.40) · 0.68 | 34.0% · 1.10 (0.96–1.36) · 0.95 | 57.5% · 1.08 (0.96–1.24) · 0.73 | 77.2% · 1.08† |
| 5% | 6.7% · 1.16 (0.99–1.46) · 1.10 | 7.5% · 1.00† | 13.7% · 1.04 (0.88–1.36) · 1.02 | 34.9% · 1.17 (0.95–1.50) · 0.75 | 64.4% · 1.09† |
| 8% | 1.6% · 1.54† | 4.7% · 1.25† | 5.3% · 1.04† | 16.0% · 1.13† | 45.1% · 1.01† |
| 11.5% | 0.4% · 2.25† | 0.9% · n/a† | 1.6% · 1.58† | 8.2% · 1.21† | 28.0% · 0.84† |

**SOL, down**

| z | 24h weekday | Weekend 52h | Weekday 52h | 7d | 30d |
|---|---|---|---|---|---|
| 2% | 58.8% · 0.93 (0.87–0.99) · 1.14 | 65.4% · 1.09 (0.88–1.40) · 0.66 | 71.8% · 0.95 · 1.13 | 83.0% · 0.93 · 0.95 | 92.1% · 0.94† |
| 5% | 22.4% · 1.17 (1.07–1.30) · 1.00 | 26.2% · 1.17 (0.83–1.92) · 0.70 | 37.1% · 1.09 · 0.96 | 60.7% · 1.00 · 0.83 | 80.1% · 0.95† |
| 8% | 7.0% · 1.47 (1.29–1.80) · 0.96 | 8.4% · 0.75† | 17.2% · 1.06 · 1.01 | 41.1% · 0.99 · 0.87 | 66.9% · 0.88† |
| 11.5% | 1.8% · 1.32† | 5.6% · 0.75† | 7.0% · 1.18† | 26.2% · 1.03 · 0.92 | 56.6% · 0.88† |

ETH and up barriers are in out/key_tables.md. Reading across: at 24h, m grows with z; at 7d, 30d and weekday 52h, m ≈ 1; per-asset weekend cells are thin.

### 2.3 By k (the regime the vault sells into)
BTC, SOL and ETH pooled; only buckets inside the gate. Cell: m · s · touch ÷ GBM.

**Down barriers**

| Window | k 0.25–0.5 | 0.5–0.75 | 0.75–1.0 | 1.0–1.25 | 1.25–1.5 | 1.5–1.75 | 1.75–2.0 | 2.0–2.33 |
|---|---|---|---|---|---|---|---|---|
| 1h | 1.08 · 0.67 · 0.86 | 1.08 · 0.77 · 0.85 | 1.09 · 0.83 · 0.85 | 1.07 · 0.90 · 0.87 | 1.06 · 0.95 · 0.93 | 1.10 · 0.99 · 1.08 | 1.11 · 1.04 · 1.33 | 1.03 · 1.14 · 1.93 |
| 4h | 1.08 · 0.70 · 0.91 | 1.10 · 0.77 · 0.87 | 1.07 · 0.85 · 0.85 | 1.13 · 0.88 · 0.87 | 1.13 · 0.94 · 0.96 | 1.07 · 1.01 · 1.12 | 1.14 · 1.04 · 1.36 | 1.12 · 1.12 · 1.98 |
| 24h weekday | 0.99 · 1.02 · 1.00 | 0.99 · 1.01 · 1.01 | 1.04 · 0.97 · 1.02 | 1.11 · 0.97 · 1.06 | 1.03 · 1.05 · 1.16 | 1.03 · 1.06 · 1.24 | 1.21 · 1.09 · 1.71 | 1.22 · 1.12 · 2.17 |
| Weekend 52h | 1.05 · 0.56 · 0.76 | 0.99 · 0.63 · 0.62 | 0.90 · 0.68 · 0.47 | 0.91 · 0.75 · 0.47 | 0.95 · 0.84 · 0.58 | 1.14† | 1.33† | 1.30† |
| Weekday 52h | 1.00 · 0.93 · 0.99 | 1.00 · 0.96 · 0.98 | 1.02 · 0.98 · 1.00 | 1.02 · 0.94 · 0.91 | 1.13 · 0.97 · 1.06 | 1.09 · 1.05 · 1.29 | 0.91 · 1.16 · 1.58 | 1.13 · 1.17 · 2.34 |
| 7d | 1.04 · 0.71 · 0.91 | 1.01 · 0.83 · 0.88 | 1.03 · 0.84 · 0.83 | 1.03 · 0.91 · 0.87 | 1.10 · 0.91 · 0.88 | 1.19† | 0.95† | 1.39† |
| 30d | 0.93 · 0.82 · 0.90 | 0.85 · 0.95 · 0.86 | 0.82 · 1.00 · 0.86 | † | † | † | † | † |

Up barriers follow the same pattern; CIs are in out/key_tables.md.

### 2.4 Weekends against weekdays
Touch rate ÷ GBM with EWMA σ̂ for 52h windows, weekend / weekday:

| Asset, direction | 2% | 3% | 5% |
|---|---|---|---|
| BTC down | 0.54 / 1.05 | 0.52 / 1.03 | 0.48 / 1.09 |
| BTC up | 0.60 / 1.01 | 0.22 / 1.06 | 0.17 / 1.27 |
| SOL down | 0.91 / 1.02 | 0.79 / 1.04 | 0.69 / 1.05 |
| SOL up | 0.75 / 1.00 | 0.72 / 1.03 | 0.56 / 1.07 |
| ETH down | 0.68 / 1.02 | 0.67 / 1.04 | 0.56 / 1.06 |
| ETH up | 0.84 / 1.02 | 0.63 / 1.01 | 0.52 / 1.06 |

### 2.5 FOMC and CPI
**Prints used.** 17 FOMC statements at 14:00 ET and 24 CPI releases at 08:30 ET.
- FOMC:
  - 2024-11-07, 12-18;
  - 2025-01-29, 03-19, 05-07, 06-18, 07-30, 09-17, 10-29, 12-10;
  - 2026-01-28, 03-18, 04-29, 06-17, 07-29, 09-16, 10-28.
- CPI:
  - 2024-11-13, 12-11;
  - 2025-01-15, 02-12, 03-12, 04-10, 05-13, 06-11, 07-15, 08-12, 09-11, 10-24, 12-18;
  - 2026-01-13, 02-13, 03-11, 04-10, 05-12, 06-10, 07-14, 08-12, 09-11, 10-14, 11-10.

**Sources.**
- FOMC dates: federalreserve.gov/monetarypolicy/fomccalendars.htm. Release time: statement pages monetary20250129a.htm and monetary20261028a.htm.
- CPI dates: bls.gov/bls/news-release/cpi.htm, as archive file names. Release time: embargo lines on cpi_10242025.htm and cpi_02132026.htm.
- October 2025 CPI was not published (lapse in appropriations). The 2025-08-22 notation vote is excluded.

**Results** (directions pooled):

| Asset | Window | z | Event touch | Control touch | Ratio (90% CI) | s event / control |
|---|---|---|---|---|---|---|
| BTC | 2h | 1% | 29.3% | 14.1% | 2.08 (1.53–2.75) | 1.81 / 1.04 |
| SOL | 2h | 1% | 47.6% | 32.5% | 1.46 (1.26–1.68) | 1.65 / 0.97 |
| ETH | 2h | 1% | 48.8% | 28.5% | 1.71 (1.44–2.02) | 1.80 / 0.93 |
| SOL | 2h | 2% | 25.6% | 10.8% | 2.36 (1.70–3.10) | 1.58 / 1.06 |
| ETH | 2h | 2% | 20.7% | 8.6% | 2.42 (1.52–3.68) | 1.93 / 1.12 |
| BTC | 4h | 2% | 20.7% | 9.5% | 2.17 (1.44–2.98) | 1.99 / 1.26 |
| BTC | 24h | 3% | 24.4% | 16.6% | 1.47 (1.06–1.91) | 1.06 / 0.92 |
| ETH | 24h | 5% | 24.4% | 13.9% | 1.76 (1.17–2.51) | – |

Up-touches rose more than down-touches in this sample. That is likely sample-specific, so price from the pooled numbers.

### 2.6 Out of sample (sets λ)
All assets, down + up. LR = payout ÷ premium.

| Window | Fold | Pitch 2·D (s=1) | 2·D(s) | 2·D(s)·m | 2·D(s)·m_cons | k rule | k rule, m_cons |
|---|---|---|---|---|---|---|---|
| 1h | A→B | 0.85 | 0.95 | 0.92 | 0.88 | 0.94 | 0.86 |
| 1h | B→A | 0.91 | 1.07 | 0.97 | 0.91 | 1.06 | 0.95 |
| 24h weekday | A→B | 0.99 | 0.99 | 0.98 | 0.88 | 0.99 | 0.81 |
| 24h weekday | B→A | 1.02 | 1.07 | 1.02 | 0.88 | 1.01 | 0.83 |
| 52h weekday | A→B | 1.03 | 1.05 | 1.00 | 0.80 | 1.03 | 0.72 |
| 52h weekday | B→A | 1.05 | 1.06 | 1.02 | 0.78 | 0.98 | 0.66 |
| Weekend 24h | A→B | 0.57 | 1.12 | 1.00 | 0.82 | 0.96 | 0.73 |
| Weekend 24h | B→A | 0.63 | 1.14 | 1.02 | 0.78 | 1.04 | 0.72 |
| Weekend 52h | A→B | 0.67 | 1.00 | 1.03 | 0.71 | 0.97 | 0.62 |
| Weekend 52h | B→A | 0.71 | 1.06 | 0.99 | 0.66 | 1.02 | 0.70 |
| 7d | A→B | 0.82 | 0.98 | 0.96 | 0.76 | 0.92 | 0.67 |
| 7d | B→A | 0.87 | 1.08 | 1.01 | 0.79 | 1.09 | 0.72 |

- **Worst single cells (point m):** BTC 52h weekday up, B→A, 1.16 (1.02–1.28); BTC 52h weekday down, A→B, 1.14; BTC 24h down, A→B, 1.11. With m_cons the worst is 1.00 (0.88–1.12).
- **30d** is too thin for the z rule; the k rule gives 0.89 and 1.12 for the two folds.

### 2.7 Adverse selection
Lift of touch ÷ GBM after the prior hour moved:

| Window, direction | −3..−2σ | −2..−1σ | +2..+3σ | ≥ +3σ |
|---|---|---|---|---|
| 1h down | 1.33 (1.24–1.43) | 1.19 | 1.00 | 0.93 |
| 1h up | 1.31 | 1.11 | 1.37 (1.28–1.48) | 1.45 |
| 4h down | 1.31 | 1.12 | 1.11 | 1.14 |
| 24h down | 1.19 | 1.06 | 1.00 | 0.99 |
| 52h down | 1.23 (1.13–1.33) | 1.07 | 0.92 | 0.85 |

### 2.8 Pyth and venues
**Pyth probe (2026-11-19/20):**

| Endpoint | HTTP status |
|---|---|
| benchmarks.pyth.network/v1/shims/tradingview/history | 404 |
| benchmarks /v1/updates/price/<ts> | 401 |
| benchmarks /v1/price_feeds/ (metadata) | 200 |
| pyth.dourolabs.app/v1/real_time/history | 401 (OpenAPI: bearer access_token) |
| pyth.dourolabs.app/v1/real_time/config | 200 |
| hermes.pyth.network/v2/updates/price/<ts> | 401 |

Docs: docs.pyth.network/price-feeds/use-historic-price-data. venues.py includes Pyth automatically when PYTH_PRO_TOKEN is set.

**Cross-venue (2025-10 and 2026-10).** A consensus touch is counted when at least 2 of Binance, Coinbase and Bitstamp touch. For any median-type price, min_t median_v p_v(t) ≥ median_v min_t p_v(t). The consensus is therefore an upper bound on touches of a 3-venue median, and Binance ÷ consensus is a lower bound on how much Binance overstates.

| Window | Barriers | Binance ÷ consensus | Binance touches not confirmed |
|---|---|---|---|
| 1h | ≤1% | 1.00 | 1.0% |
| 1h | 2–3% | 1.03 | 4.7% |
| 1h | 5–6.5% | 1.08 | – |
| 1h | ≥8% | 2.0 (8 vs 4 touches) | – |
| 4h | ≤1% | 1.00 | – |
| 4h | 2–3% | 1.01 | – |
| 4h | 5–6.5% | 1.06 | – |
| 4h | ≥8% | 1.32 | – |
| 24h | ≤3% | 1.00 | – |
| 24h | 5–6.5% | 1.00 | – |
| 24h | ≥8% | 1.07 | – |

- Mean MAE differences are within ±10 bp.
- On 10 October 2025 the largest 1-minute BTC down wick was 5.18% on Binance, 2.63% on Coinbase and 2.20% on Bitstamp. For SOL it was 15.05% on Bitstamp and 3.90% on Binance.
- Conclusion: Binance is neutral inside the gate and conservative in deep tails. Pyth's confidence and two-print rules are unmeasured.

## 3. Pricing takeaways
### 3.1 Where 2·D_B is honest
- **Honest (m ≈ 1, CI ≤ ~1.15):**
  - 7d and 30d windows;
  - weekday 52h windows;
  - weekend windows inside the gate, with the weekend σ;
  - 24h weekday windows up to k ≈ 1.75.
- **Mildly dishonest (m 1.05–1.2):**
  - 1h and 4h windows everywhere in the gate (touch ≈ 2.1–2.3 D_B);
  - 24h windows at k 1.75–2.33.
- **Dishonest:** calm-regime deep tails, where by-z m reaches 1.5–3.6 and D_B is 3–30× too low.
  - They sit beyond the gate, so keep refusing them.
  - Any Hit Board level there must be priced from an empirical upper-CI floor.
- **The anchor D_B is wrong without s:**
  - too high near the money and on weekends;
  - too low at the gate edge and at events.

### 3.2 Safe to sell
| Window | Barrier range | Conditions |
|---|---|---|
| Weekend | k 0.4–1.5 | Weekend s and pooled-asset k tables |
| 24h and 52h weekday | k 0.4–2.3 | – |
| 7d | k 0.4–1.5 | – |
| 30d | k 0.4–1.0 | Higher λ |
| 1h and 4h | k 0.4–2.3 | With the breaker |
| Event 2h/4h | k 0.4–1.5 | Only with s_event ≈ 1.7 (BTC 1.6–2.0, SOL 1.5–1.9, ETH 1.4–2.2) |

**Not safe:** D* < 1% from the model; per-asset † cells; events without the multiplier; sales within an hour of a ≥ 2σ move.

### 3.3 λ
Price: π = X·[2p̄·m·(1+λ) + 2p̄·f + e] + g, with p̄ anchored at D(σ̂·s(k, class)).

| Pricing tables | λ | Basis |
|---|---|---|
| Point k tables | 0.25 (0.20–0.30) | Worst pooled out-of-sample LR 1.12; worst single cell 1.16 (CI to 1.28); fold-to-fold m varies about ±10% |
| Weekend 52h, 30d, or per-asset cells | 0.30–0.40 | Thin samples |
| m_cons tables | 0.05–0.10 | Out-of-sample LR ≤ 0.98; worst single 1.00 |
| Events | s_event plus 0.30 | 41 prints |
| 1h/4h | 0.30 plus the breaker | Adverse selection |

- At λ = 0.25 the expected underwriting margin is about 20% of the premium.
- Do not stack m_cons with λ ≥ 0.25: that is 35–50% above fair.

### 3.4 Tables layout
- **Key:** class {weekday, weekend, event} × horizon bucket {≤2h, ≤6h, ≤30h, ≤60h, ≤8d, ≤31d} × direction × 8 gate k buckets.
- **Values:** s, m and m_cons as u16 basis points, about 1.7 KB in total.
- **Lookup:**
  1. Compute k from σ̂.
  2. Interpolate in log-horizon between buckets.
  3. Refuse k outside the table.
- **VolState:** EWMA accumulators at exactly 2h, 4h, 8h, 48h and 45d on 5-minute returns, since the tables are defined against those.

## 4. Limitations
- **One two-year sample with strong down-drift** (SOL −56%). Prefer pooled or k tables, and refit each season.
- **Binance is not Pyth:** USDT not USD, no confidence filter, and Pyth refit needs paid history.
- **Thin samples:** 107 weekends, about 25 independent months, 41 prints.
- **The bootstrap does not cover long-memory regime shifts;** the fold-to-fold spread is the better guide.
- **1h seasonality is not modelled.**
- **The on-chain σ̂ samples Pyth, not Binance;** validate it after launch.
- **The adverse-selection test is a proxy** that conditions on the prior hour only.

## 5. Recommended changes to PLAN.md
See the plan_changes field of this report.

## 6. Files
- run.py
- airbag_calib/*.py
- tests/test_calib.py
- out/tables.json, out/touch_freq.csv, out/k_tables.json, out/backtest.json
- out/event_uplift.json, out/adverse_selection.json, out/spot_checks.json, out/halflife.json, out/data_quality.json
- out/pyth_access.json, out/venue_wicks.json
- out/summary.md, out/key_tables.md (generated)
- data/ (gitignored)
- onchain_fit.py → out/onchain_fit.json, to_tables.py, tablespec.py, tests/test_to_tables.py: the same estimators re-run at the on-chain `TablesParams` keys and the generator of the on-chain tables (format v2: `tables/launch-v2.json`; added 2026-11-25; docs/TABLES.md)
- format_study.py → out/format_study.json, FORMAT_STUDY.md: overprice of candidate on-chain table formats (measurement only)
- c8.py (the format-v2 cell fitter and validation harness), golden_v2.py + golden_v2_engine.mjs → tables/launch-v2.golden.json: format v2 (docs/TABLES.md "Format v2")
