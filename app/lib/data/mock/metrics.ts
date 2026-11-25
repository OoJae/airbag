/**
 * Dashboard numbers before launch. Totals are the Monte Carlo v2 expectation for the launch setup
 * "Recoverable-first" at realistic demand, λ = 0.30, live period 27 Nov 2026 – 1 Jan 2027
 * (research/montecarlo/FINDINGS_v2.md, summary table). Splits the model does not report
 * (latency bins, claim states, the P&L attribution lines) are illustrative and sum to those totals.
 * The calibration backtest panel is real data (lib/data/fixtures/calibration-backtest.ts).
 * At launch the indexer's reconciled endpoint replaces this file.
 */
import type { MetricsSource } from "../sources";
import type { DashboardMetrics } from "../types";
import { BACKTEST_SOURCE, BACKTEST_SPLIT, CALIBRATION_BACKTEST } from "../fixtures/calibration-backtest";

export const PROJECTION: DashboardMetrics = {
  provenance: "projection",
  provenanceNote:
    "Projection, not live data. Totals come from Monte Carlo v2 (setup “Recoverable-first”, realistic demand, λ = 0.30; research/montecarlo/FINDINGS_v2.md). Splits marked “illustrative” are placeholders that sum to those totals. The indexer replaces every number at launch.",
  periodLabel: "27 Nov 2026 – 1 Jan 2027 (projected)",
  // FINDINGS_v2: outside wallets 27–38 at 5–7 claims each; team wallets counted separately.
  wallets: { outside: 32, team: 3, promo: 9 },
  // FINDINGS_v2: 189 claims, average fill $17. State split illustrative.
  claims: { total: 189, open: 22, paid: 41, expired: 112, sold: 14, avgCoverUsd: 17 },
  payouts: {
    count: 41,
    totalUsd: 697,
    medianSeconds: 5,
    p95Seconds: 13,
    // Illustrative: publish → on-chain is 2–4 s for Pyth today (spikes/oracles/NOTES.md §1.3), plus the prover.
    latency: [
      { label: "0–2 s", from: 0, to: 2, count: 0 },
      { label: "2–4 s", from: 2, to: 4, count: 7 },
      { label: "4–6 s", from: 4, to: 6, count: 16 },
      { label: "6–8 s", from: 6, to: 8, count: 9 },
      { label: "8–12 s", from: 8, to: 12, count: 6 },
      { label: "12–20 s", from: 12, to: 20, count: 2 },
      { label: "20–60 s", from: 20, to: 60, count: 1 },
      { label: "60 s +", from: 60, to: Infinity, count: 0 },
    ],
  },
  reserve: {
    // FINDINGS_v2 recommendation: $3,000 reserve, cover ≤ 30 % / ladder ≤ 70 %. Open cover illustrative.
    reserveUsd: 3412,
    openCoverUsd: 1186,
    byBucket: [
      { label: "Weekend cover", openCoverUsd: 125, capUsd: 900 },
      { label: "Hit Board ladder", openCoverUsd: 1061, capUsd: 2100 },
    ],
  },
  // FINDINGS_v2: fee-paying $1.2K realistic; fee-free (keeper re-anchoring) ≈ $7.3K.
  volume: { feePayingUsd: 1200, feeFreeUsd: 7300 },
  // FINDINGS_v2: DAO fees $12; equal creator fees come back to us.
  fees: { daoUsd: 12, creatorUsd: 12 },
  // Illustrative live reliability buckets (predicted vs realised touch rate).
  reliability: [
    { predicted: 0.05, realized: 0.04, n: 38 },
    { predicted: 0.15, realized: 0.17, n: 51 },
    { predicted: 0.25, realized: 0.22, n: 44 },
    { predicted: 0.4, realized: 0.43, n: 35 },
    { predicted: 0.6, realized: 0.57, n: 21 },
  ],
  backtest: CALIBRATION_BACKTEST,
  backtestNote: `Real data: ${BACKTEST_SOURCE}. Two folds split at ${BACKTEST_SPLIT}; 90% CI by calendar block bootstrap. Binance spot as a proxy for Pyth.`,
  pnl: {
    // Illustrative lines that sum to FINDINGS_v2's expected vault result (+$487).
    items: [
      { label: "Premiums received", usd: 1312, note: "curve cost + loading + fee share kept by the vault" },
      { label: "Creator fees (1%)", usd: 12 },
      { label: "Payouts", usd: -697 },
      { label: "Pool result at final lock", usd: -37, note: "LP + escrowed tokens, before leakage" },
      { label: "Seed leakage", usd: -99, note: "15% LVR + 15% impact + pm-AMM depth allowance (FINDINGS_v2)" },
      { label: "Prover bounties", usd: -4 },
    ],
    vaultUsd: 487,
    sunk: [
      { label: "Hermes + RPC", usd: -1400 },
      { label: "pm-AMM rent, 16 markets (0.84 SOL)", usd: -62 },
      { label: "Promo credits", usd: -87 },
    ],
    allInUsd: -1062,
  },
  seedsRecoverableUsd: 4000,
};

export class MockMetricsSource implements MetricsSource {
  async getDashboard(): Promise<DashboardMetrics> {
    return PROJECTION;
  }
}
