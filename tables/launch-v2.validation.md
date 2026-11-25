# Pricing tables launch-v2: validation (generated)

Written by `airbag tables validate --write` (cli/src/tables/validate.ts) through the WASM quote engine. Do not edit by hand. Format: docs/TABLES.md "Format v2".

- **Result:** PASS
- **On-chain checks:** validate_tables accepts the table; Borsh length 3264 B; sha256 equals the provenance.
- **Borsh sha256 (the update_tables params_hash):** `18498b7ada74ff7aa85d582a27ee74f9eb073eca4c62ae6445ba9f82bf6336f1`.
- **Golden vectors (V2.8) through the engine:** 15/15 bit-exact (class, k keys, ranges, m, s, σ_eff, D*, anchor smile, anchor D* and z, up refusal).
- **Engine vs float model:** max |ΔD*| 2.39e-8 at the same entry over 1866 priced points; 0 point(s) where the program's fixed-point k picks another entry than the float k; max |Δratio| 2.60e-6 where the entries agree; largest summary difference from the generator 0.000005.

Model = 2·D*·m per unit of cover (pool cost + path loading, before λ), priced by the program's own k keys, table lookup (class from the window, dearer entry over the horizon margin and the ±25 bps log-price k margin), gate D* and premium. Empirical = the touch frequency of the k bin × τ group (2024-11 → 2026-11), the asset's own when reliable, else BTC+SOL+ETH pooled. Margin after λ = model × (1 + λ) ÷ empirical − 1. Percentiles are over points with a reliable reference.

## Summary: engine against the generator

| Set | source | median | p25 | p75 | p90 | worst after λ | below reliable | below thin (after λ) | sellable points |
|---|---|---|---|---|---|---|---|---|---|
| launch | WASM engine | 1.147 | 1.060 | 1.328 | 1.561 | 30.3 % | 0 | 22 (1) | 543 |
| launch | float model (here) | 1.147 | 1.060 | 1.328 | 1.561 | 30.3 % | 0 | 22 (1) | 543 |
| launch | generator (file) | 1.147 | 1.060 | 1.328 | 1.561 | 30.3 % | 0 | 22 (1) | 543 |
| sweep | WASM engine | 1.159 | 1.052 | 1.354 | 1.653 | 30.3 % | 0 | 43 (10) | 1222 |
| sweep | float model (here) | 1.159 | 1.052 | 1.354 | 1.653 | 30.3 % | 0 | 43 (10) | 1222 |
| sweep | generator (file) | 1.159 | 1.052 | 1.354 | 1.653 | 30.3 % | 0 | 43 (10) | 1222 |

## Per product (engine; reliable references)

| Product | points | median | min | generator median (min) |
|---|---|---|---|---|
| hitboard-btc-down endgame | 52 | 1.094 | 1.003 | 1.094 (1.003) |
| hitboard-btc-down | 35 | 1.163 | 1.018 | 1.163 (1.018) |
| hitboard-btc-up endgame | 51 | 1.130 | 1.004 | 1.130 (1.004) |
| hitboard-btc-up | 35 | 1.261 | 1.031 | 1.261 (1.031) |
| hitboard-sol-down endgame | 51 | 1.083 | 1.006 | 1.083 (1.006) |
| hitboard-sol-down | 30 | 1.135 | 1.033 | 1.135 (1.033) |
| hitboard-sol-up endgame | 53 | 1.077 | 1.006 | 1.077 (1.006) |
| hitboard-sol-up | 35 | 1.170 | 1.052 | 1.170 (1.052) |
| weekend-btc-down | 40 | 1.278 | 1.002 | 1.278 (1.002) |
| weekend-sol-down | 41 | 1.168 | 1.005 | 1.168 (1.005) |

## Launch points below a thin empirical estimate (not failures)

- launch rung weekend-btc-down h1 tg2 k1.75: model 0.0457 < thin empirical 0.0510 (covered after λ)
- launch rung weekend-sol-down h1 tg0 k2: model 0.0390 < thin empirical 0.0404 (covered after λ)
- launch rung weekend-sol-down h1 tg1 k1.75: model 0.0587 < thin empirical 0.0608 (covered after λ)
- launch rung weekend-sol-down h1 tg1 k2: model 0.0396 < thin empirical 0.0438 (covered after λ)
- launch rung weekend-sol-down h1 tg2 k2: model 0.0398 < thin empirical 0.0423 (covered after λ)
- launch rung hitboard-btc-down h3 tg1 k2.33: model 0.0679 < thin empirical 0.0774 (covered after λ)
- launch rung hitboard-btc-down h3 tg2 k1.5: model 0.1591 < thin empirical 0.1612 (covered after λ)
- launch rung hitboard-btc-down h3 tg2 k2.33: model 0.0709 < thin empirical 0.0800 (covered after λ)
- launch rung hitboard-btc-up k0.9 p90 h3 tg2 k0.75: model 0.3197 < thin empirical 0.3236 (covered after λ)
- launch rung hitboard-btc-up h3 tg2 k1: model 0.2067 < thin empirical 0.2193 (covered after λ)
- launch rung hitboard-sol-down h3 tg0 k2.33: model 0.0449 < thin empirical 0.0462 (covered after λ)
- launch rung hitboard-sol-down h3 tg1 k2.33: model 0.0476 < thin empirical 0.0651
- launch rung hitboard-sol-down h3 tg2 k2.33: model 0.0510 < thin empirical 0.0662 (covered after λ)
- launch rung hitboard-sol-up k0.9 p10 h3 tg2 k0.75: model 0.3441 < thin empirical 0.3464 (covered after λ)
- launch rung hitboard-sol-up k0.9 p50 h3 tg2 k0.75: model 0.3294 < thin empirical 0.3464 (covered after λ)
- launch rung hitboard-sol-up k0.9 p90 h3 tg2 k0.75: model 0.3082 < thin empirical 0.3464 (covered after λ)
- launch rung hitboard-sol-up h3 tg1 k2.33: model 0.0353 < thin empirical 0.0366 (covered after λ)
- launch rung hitboard-sol-up h3 tg2 k0.5: model 0.4687 < thin empirical 0.4721 (covered after λ)
- launch rung hitboard-sol-up h3 tg2 k0.75: model 0.3269 < thin empirical 0.3464 (covered after λ)
- launch rung hitboard-sol-up h3 tg2 k1: model 0.2145 < thin empirical 0.2216 (covered after λ)
- launch rung hitboard-sol-up h3 tg2 k1.25: model 0.1410 < thin empirical 0.1425 (covered after λ)
- launch rung hitboard-sol-up h3 tg2 k2.33: model 0.0330 < thin empirical 0.0371 (covered after λ)

## Launch rungs at creation

Placed as the rung factory does (D* inside the sales band less 50 bps). The model is at the bin's mean (k, τ), at this σ̂, against the bin's empirical rate (the generator's comparison); the rung's own model is in brackets.

| Rung, σ̂ | class | k | k × 1e4 [range] | m / s | D* | model (at rung) | empirical (ref) | margin after λ | MC v2 | status |
|---|---|---|---|---|---|---|---|---|---|---|
| weekend-btc-down k1.6 p10 | to-Monday | 1.6 | 16000 [4–5] | 2.2688 / 0.7830 | 2.10 % | 8.94 % (9.52 %) | 4.90 % (thin) | 137.0 % | 7.86 % | thin |
| weekend-btc-down k1.6 p50 | to-Monday | 1.6 | 16000 [5–5] | 2.2688 / 0.7830 | 2.11 % | 9.01 % (9.59 %) | 4.90 % (thin) | 139.0 % | 7.86 % | thin |
| weekend-btc-down k1.6 p90 | to-Monday | 1.6 | 16000 [5–5] | 2.2688 / 0.7830 | 2.14 % | 9.13 % (9.72 %) | 4.90 % (thin) | 142.1 % | 7.86 % | thin |
| weekend-sol-down k1.6 p10 | to-Monday | 1.6 | 16000 [5–5] | 1.4208 / 0.8619 | 3.30 % | 8.87 % (9.37 %) | 8.37 % (thin) | 37.8 % | 8.04 % | thin |
| weekend-sol-down k1.6 p50 | to-Monday | 1.6 | 16000 [5–5] | 1.4208 / 0.8619 | 3.35 % | 9.01 % (9.51 %) | 8.37 % (thin) | 39.9 % | 8.04 % | thin |
| weekend-sol-down k1.6 p90 | to-Monday | 1.6 | 15999 [5–5] | 1.4208 / 0.8619 | 3.43 % | 9.22 % (9.73 %) | 8.37 % (thin) | 43.2 % | 8.04 % | thin |
| hitboard-btc-down k0.45 p10 | other | 0.45 | 4499 [0–0] | 1.1451 / 0.7464 | 28.52 % | 74.89 % (65.31 %) | 67.61 % (thin) | 44.0 % | 69.97 % | thin |
| hitboard-btc-down k0.45 p50 | other | 0.45 | 4500 [0–0] | 1.1451 / 0.7464 | 28.95 % | 75.91 % (66.31 %) | 67.61 % (thin) | 46.0 % | 69.97 % | thin |
| hitboard-btc-down k0.45 p90 | other | 0.45 | 4499 [0–0] | 1.1451 / 0.7464 | 29.66 % | 77.58 % (67.93 %) | 67.61 % (thin) | 49.2 % | 69.97 % | thin |
| hitboard-btc-down k0.9 p10 | other | 0.9 | 9000 [2–2] | 1.1707 / 0.8619 | 15.79 % | 38.99 % (36.96 %) | 32.20 % (thin) | 57.4 % | 42.02 % | thin |
| hitboard-btc-down k0.9 p50 | other | 0.9 | 8999 [2–2] | 1.1707 / 0.8619 | 16.14 % | 39.84 % (37.80 %) | 32.20 % (thin) | 60.8 % | 42.02 % | thin |
| hitboard-btc-down k0.9 p90 | other | 0.9 | 8999 [2–2] | 1.1707 / 0.8619 | 16.73 % | 41.21 % (39.17 %) | 32.20 % (thin) | 66.4 % | 42.02 % | thin |
| hitboard-btc-up k0.45 p10 | other | 0.45 | 4499 [0–0] | 1.1368 / 0.8619 | 28.67 % | 73.58 % (65.19 %) | 69.34 % (thin) | 38.0 % | 66.78 % | thin |
| hitboard-btc-up k0.45 p50 | other | 0.45 | 4500 [0–0] | 1.1368 / 0.8619 | 28.17 % | 72.41 % (64.05 %) | 69.34 % (thin) | 35.8 % | 66.78 % | thin |
| hitboard-btc-up k0.45 p90 | other | 0.45 | 4499 [0–0] | 1.1368 / 0.8619 | 27.38 % | 70.56 % (62.25 %) | 69.34 % (thin) | 32.3 % | 66.78 % | thin |
| hitboard-btc-up k0.9 p10 | other | 0.9 | 9000 [2–2] | 1.0737 / 0.9042 | 14.96 % | 33.96 % (32.12 %) | 32.36 % (thin) | 36.4 % | 29.76 % | thin |
| hitboard-btc-up k0.9 p50 | other | 0.9 | 9000 [2–2] | 1.0737 / 0.9042 | 14.60 % | 33.19 % (31.35 %) | 32.36 % (thin) | 33.3 % | 29.76 % | thin |
| hitboard-btc-up k0.9 p90 | other | 0.9 | 8999 [2–2] | 1.0737 / 0.9042 | 14.04 % | 31.97 % (30.15 %) | 32.36 % (thin) | 28.4 % | 29.76 % | thin-low |
| hitboard-sol-down k0.45 p10 (placed at k 0.48) | other | 0.48 | 4800 [0–0] | 1.0000 / 0.9953 | 34.38 % | 77.58 % (68.76 %) | 70.06 % (thin) | 43.9 % | 72.88 % | thin |
| hitboard-sol-down k0.45 p50 (placed at k 0.51) | other | 0.51 | 5100 [0–1] | 1.0000 / 0.9953 | 34.44 % | 58.47 % (68.89 %) | 52.40 % (thin) | 45.1 % | 58.91 % | thin |
| hitboard-sol-down k0.45 p90 (placed at k 0.53) | other | 0.53 | 5299 [1–1] | 1.0000 / 0.9487 | 34.21 % | 61.51 % (68.41 %) | 52.40 % (thin) | 52.6 % | 58.91 % | thin |
| hitboard-sol-down k0.9 p10 | other | 0.9 | 8999 [2–2] | 1.0524 / 0.9487 | 19.15 % | 42.08 % (40.31 %) | 40.25 % (thin) | 35.9 % | 44.84 % | thin |
| hitboard-sol-down k0.9 p50 | other | 0.9 | 9000 [2–2] | 1.0524 / 0.9487 | 19.99 % | 43.84 % (42.08 %) | 40.25 % (thin) | 41.6 % | 44.84 % | thin |
| hitboard-sol-down k0.9 p90 | other | 0.9 | 9000 [2–2] | 1.0524 / 0.9487 | 21.28 % | 46.52 % (44.78 %) | 40.25 % (thin) | 50.3 % | 44.84 % | thin |
| hitboard-sol-up k0.45 p10 | other | 0.45 | 4499 [0–0] | 1.1061 / 0.8215 | 26.96 % | 67.99 % (59.65 %) | 63.04 % (thin) | 40.2 % | 63.45 % | thin |
| hitboard-sol-up k0.45 p50 | other | 0.45 | 4500 [0–0] | 1.1061 / 0.8215 | 26.10 % | 66.01 % (57.74 %) | 63.04 % (thin) | 36.1 % | 63.45 % | thin |
| hitboard-sol-up k0.45 p90 | other | 0.45 | 4500 [0–0] | 1.1061 / 0.8215 | 24.85 % | 63.14 % (54.97 %) | 63.04 % (thin) | 30.2 % | 63.45 % | thin |
| hitboard-sol-up k0.9 p10 | other | 0.9 | 8999 [2–2] | 1.1388 / 0.9042 | 14.27 % | 34.41 % (32.51 %) | 34.64 % (thin) | 29.2 % | 27.79 % | thin-low |
| hitboard-sol-up k0.9 p50 | other | 0.9 | 8999 [2–2] | 1.1388 / 0.9042 | 13.63 % | 32.94 % (31.04 %) | 34.64 % (thin) | 23.6 % | 27.79 % | thin-low |
| hitboard-sol-up k0.9 p90 | other | 0.9 | 9000 [2–2] | 1.1388 / 0.9042 | 12.71 % | 30.82 % (28.96 %) | 34.64 % (thin) | 15.7 % | 27.79 % | thin-low |

## Launch rungs over their sellable life

513 sellable bin points; status counts: ok 423, thin 72, thin-low 18. The 12 lowest margins with a reliable reference:

| Rung | bin | k | τ | m / s | model | empirical (ref) | margin after λ | MC v2 | status |
|---|---|---|---|---|---|---|---|---|---|
| weekend-btc-down | h0 tg0 k2 | 2.16 | 2 h | 3.6984 / 0.9953 | 11.21 % | 11.18 % (pooled) | 30.3 % | 17.45 % | ok |
| hitboard-btc-down endgame | h0 tg2 k0.5 | 0.62 | 19 h | 1.1000 / 0.8619 | 52.80 % | 52.62 % (own) | 30.4 % | 48.46 % | ok |
| hitboard-btc-up endgame | h0 tg2 k0.25 | 0.36 | 19 h | 1.0344 / 0.8619 | 69.22 % | 68.97 % (own) | 30.5 % | 65.79 % | ok |
| hitboard-btc-down endgame | h0 tg2 k0.75 | 0.87 | 19 h | 1.1254 / 0.9042 | 38.42 % | 38.27 % (own) | 30.5 % | 33.89 % | ok |
| hitboard-btc-up endgame | h0 tg2 k0.5 | 0.62 | 19 h | 1.0607 / 0.8619 | 49.75 % | 49.53 % (own) | 30.6 % | 46.08 % | ok |
| hitboard-btc-down endgame | h1 tg0 k0.5 | 0.62 | 33 h | 1.0451 / 0.9487 | 54.77 % | 54.52 % (own) | 30.6 % | 48.75 % | ok |
| weekend-sol-down | h0 tg0 k2.33 | 2.53 | 2 h | 2.6811 / 1.1494 | 7.50 % | 7.46 % (pooled) | 30.7 % | – | ok |
| hitboard-btc-up endgame | h0 tg2 k0.75 | 0.87 | 19 h | 1.1155 / 0.8619 | 34.50 % | 34.32 % (own) | 30.7 % | 31.46 % | ok |
| hitboard-btc-down endgame | h1 tg0 k0.75 | 0.87 | 33 h | 1.0767 / 0.9487 | 39.47 % | 39.26 % (own) | 30.7 % | 34.01 % | ok |
| hitboard-btc-down endgame | h0 tg2 k1.25 | 1.37 | 19 h | 1.1248 / 0.9953 | 19.27 % | 19.16 % (own) | 30.7 % | 16.64 % | ok |
| hitboard-sol-up endgame | h0 tg2 k0.25 | 0.36 | 19 h | 1.0377 / 0.8215 | 67.47 % | 67.06 % (own) | 30.8 % | 65.37 % | ok |
| hitboard-sol-down endgame | h0 tg2 k0.5 | 0.62 | 19 h | 1.0947 / 0.8619 | 53.01 % | 52.68 % (own) | 30.8 % | 48.88 % | ok |

## Sweep (every asset, direction and family the classes price)

1296 bin points, 1222 sellable, 0 flagged below a reliable empirical frequency. Lowest margins:

| Point | bin | model | empirical (ref) | margin after λ | MC v2 | status |
|---|---|---|---|---|---|---|
| BTC down to_monday | h0 tg0 k2 | 11.21 % | 11.18 % (pooled) | 30.3 % | 17.45 % | ok |
| BTC down weekday | h0 tg2 k0.5 | 52.80 % | 52.62 % (own) | 30.4 % | 48.46 % | ok |
| BTC up weekday | h0 tg2 k0.25 | 69.22 % | 68.97 % (own) | 30.5 % | 65.79 % | ok |
| ETH down to_monday | h1 tg0 k0.25 | 56.34 % | 56.14 % (own) | 30.5 % | 57.88 % | ok |
| BTC down weekday | h0 tg2 k0.75 | 38.42 % | 38.27 % (own) | 30.5 % | 33.89 % | ok |
| ETH down to_monday | h0 tg0 k2.33 | 7.49 % | 7.46 % (pooled) | 30.5 % | – | ok |
| ETH up weekday | h0 tg2 k0.25 | 67.02 % | 66.74 % (own) | 30.5 % | 65.50 % | ok |
| BTC up weekday | h0 tg2 k0.5 | 49.75 % | 49.53 % (own) | 30.6 % | 46.08 % | ok |
| BTC up to_monday | h0 tg0 k2.33 | 6.17 % | 6.14 % (pooled) | 30.6 % | – | ok |
| BTC down weekday | h1 tg0 k0.5 | 54.77 % | 54.52 % (own) | 30.6 % | 48.75 % | ok |
| ETH down weekday | h0 tg2 k0.5 | 52.79 % | 52.54 % (own) | 30.6 % | 48.74 % | ok |
| SOL down to_monday | h0 tg0 k2.33 | 7.50 % | 7.46 % (pooled) | 30.7 % | – | ok |
| BTC up weekday | h0 tg2 k0.75 | 34.50 % | 34.32 % (own) | 30.7 % | 31.46 % | ok |
| ETH up weekday | h0 tg2 k0.5 | 47.71 % | 47.46 % (own) | 30.7 % | 45.86 % | ok |
| ETH down to_monday | h1 tg0 k0.5 | 38.83 % | 38.63 % (own) | 30.7 % | 42.34 % | ok |

## Per cell: every historical pair the cell would have sold (generator)

| Cell | n | touch rate | model ÷ empirical | margin after λ | binding |
|---|---|---|---|---|---|
| BTC other down h1 k0 | 27458 | 67.83 % | 1.005 | 30.7 % | weekday tg0 k0.25 sub-bin |
| ETH other up h0 k0 | 223007 | 63.83 % | 1.012 | 31.6 % | weekday k-bin point |
| BTC other down h1 k1 | 34265 | 54.21 % | 1.015 | 32.0 % | weekday k-bin point |
| ETH to_monday down h2 k5 | 12640 | 15.39 % | 1.018 | 32.3 % | to_monday k-bin point |
| SOL other up h0 k0 | 209141 | 63.48 % | 1.018 | 32.3 % | weekday k-bin point |
| ETH other down h1 k1 | 34298 | 53.55 % | 1.020 | 32.5 % | weekday k-bin point |
| SOL other down h1 k1 | 34231 | 54.00 % | 1.020 | 32.6 % | weekday k-bin point |
| SOL other down h1 k3 | 18843 | 27.00 % | 1.023 | 33.0 % | weekday k-bin point |
| SOL other up h1 k3 | 18843 | 23.46 % | 1.024 | 33.1 % | weekday k-bin point |
| SOL to_monday down h1 k0 | 17999 | 62.99 % | 1.025 | 33.2 % | to_monday k-bin point |
| SOL other down h1 k2 | 24342 | 38.46 % | 1.026 | 33.4 % | weekday k-bin point |
| SOL other up h1 k0 | 39775 | 65.55 % | 1.027 | 33.5 % | weekday k-bin point |

Cells below 1.0: 0.

## Events

| Print | add-on (bps) | verified |
|---|---|---|
| FOMC 2026-12-09T19:00:00Z | 33 | yes |
| CPI 2026-12-10T13:30:00Z | 34 | yes |
