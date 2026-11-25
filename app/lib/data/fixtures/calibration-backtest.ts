/**
 * REAL backtest numbers (not mock), extracted from research/calibration/out/backtest.json → `summary`,
 * rows with asset = ALL, direction = both, column LR_m: out-of-sample payout ÷ premium for $1 cover
 * sold at every window whose anchored D* is inside 1–35 %, priced with the path multiplier m and
 * λ = 0. Two folds split at 2025-11-10; 90 % CI from a calendar block bootstrap on the test half.
 * Data is Binance spot as a proxy for Pyth (P0_STATUS.md §1 row 8). Regenerate from that file
 * when the calibration is refit; do not edit by hand.
 */
import type { CalibrationPoint } from "../types";

export const BACKTEST_SOURCE = "research/calibration/out/backtest.json (summary, ALL assets, both directions, LR_m)";
export const BACKTEST_SPLIT = "2025-11-10T00:00Z";

export const CALIBRATION_BACKTEST: CalibrationPoint[] = [
  { windowType: "all", horizon: "1h", fold: "A->B", ratio: 0.9182, lo: 0.9045, hi: 0.9333, nSold: 84346, label: "All windows 1h" },
  { windowType: "all", horizon: "1h", fold: "B->A", ratio: 0.9658, lo: 0.953, hi: 0.9801, nSold: 101832, label: "All windows 1h" },
  { windowType: "all", horizon: "4h", fold: "A->B", ratio: 0.9646, lo: 0.9469, hi: 0.9844, nSold: 145494, label: "All windows 4h" },
  { windowType: "all", horizon: "4h", fold: "B->A", ratio: 0.9827, lo: 0.9636, hi: 1.0016, nSold: 167266, label: "All windows 4h" },
  { windowType: "all", horizon: "24h", fold: "A->B", ratio: 1.0108, lo: 0.9897, hi: 1.0332, nSold: 101887, label: "All windows 24h" },
  { windowType: "all", horizon: "24h", fold: "B->A", ratio: 0.9854, lo: 0.9594, hi: 1.0099, nSold: 94067, label: "All windows 24h" },
  { windowType: "all", horizon: "52h", fold: "A->B", ratio: 1.0186, lo: 0.9956, hi: 1.0426, nSold: 112247, label: "All windows 52h" },
  { windowType: "all", horizon: "52h", fold: "B->A", ratio: 0.9933, lo: 0.9652, hi: 1.0221, nSold: 89159, label: "All windows 52h" },
  { windowType: "all", horizon: "7d", fold: "A->B", ratio: 0.9635, lo: 0.8668, hi: 1.0591, nSold: 28670, label: "All windows 7d" },
  { windowType: "all", horizon: "7d", fold: "B->A", ratio: 1.0062, lo: 0.971, hi: 1.0426, nSold: 15821, label: "All windows 7d" },
  { windowType: "weekend", horizon: "1h", fold: "A->B", ratio: 0.8646, lo: 0.8301, hi: 0.8946, nSold: 17604, label: "Weekends 1h" },
  { windowType: "weekend", horizon: "1h", fold: "B->A", ratio: 0.9812, lo: 0.949, hi: 1.0127, nSold: 24526, label: "Weekends 1h" },
  { windowType: "weekend", horizon: "4h", fold: "A->B", ratio: 0.9061, lo: 0.8557, hi: 0.9559, nSold: 31338, label: "Weekends 4h" },
  { windowType: "weekend", horizon: "4h", fold: "B->A", ratio: 1.0186, lo: 0.9786, hi: 1.0579, nSold: 38314, label: "Weekends 4h" },
  { windowType: "weekend", horizon: "24h", fold: "A->B", ratio: 0.9963, lo: 0.91, hi: 1.0751, nSold: 12919, label: "Weekends 24h" },
  { windowType: "weekend", horizon: "24h", fold: "B->A", ratio: 1.0153, lo: 0.9644, hi: 1.0629, nSold: 9295, label: "Weekends 24h" },
  { windowType: "weekend", horizon: "52h", fold: "A->B", ratio: 1.0303, lo: 0.9346, hi: 1.1275, nSold: 551, label: "Weekends 52h" },
  { windowType: "weekend", horizon: "52h", fold: "B->A", ratio: 0.9875, lo: 0.9409, hi: 1.0329, nSold: 460, label: "Weekends 52h" },
];
