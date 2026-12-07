/**
 * The "Saved by Airbag" wall: indexer payouts (`/v1/payouts`, lib/chain/indexer.ts `IndexedPayout`)
 * as display rows and totals. Display only: the Verify page re-checks each payout from the chain.
 */
import type { IndexedPayout } from "./chain/indexer";
import { ASSET_BY_INDEX } from "./chain/units";
import type { Asset, Direction } from "./data/types";

export interface SavedRow {
  claim: string;
  /** The prove transaction that paid the claim. */
  signature: string;
  asset: Asset | null;
  direction: Direction | null;
  /** The claim's level (USD). */
  level: number | null;
  product: "cover" | "ladder" | null;
  coverUsd: number;
  /** The touching print: price (USD) and publish time (unix s). */
  printPrice: number | null;
  publishTime: number | null;
  /** When the payout landed (block time, unix s). */
  paidAt: number | null;
  /** Seconds from the print's publish time to the payout's block. */
  latencySeconds: number | null;
  prover: string | null;
  owner: string | null;
  rule: "a" | "b" | "c" | null;
}

const RULES = ["a", "b", "c"] as const;

/** A decimal × 1e18 string as a JS number (display precision). */
export function e18ToNumber(v: string): number {
  const big = BigInt(v);
  const neg = big < 0n;
  const abs = neg ? -big : big;
  // keep 8 decimals exactly before going to floating point
  const n = Number(abs / 10n ** 10n) / 1e8;
  return neg ? -n : n;
}

export function savedRow(p: IndexedPayout): SavedRow {
  const latency =
    p.latencySeconds ?? (p.blockTime !== null && p.publishTime !== null ? p.blockTime - p.publishTime : null);
  return {
    claim: p.claim,
    signature: p.signature,
    asset: p.asset === null ? null : (ASSET_BY_INDEX[p.asset] ?? null),
    direction: p.direction === null ? null : p.direction === 1 ? "up" : "down",
    level: p.barrierE8 === null ? null : p.barrierE8 / 1e8,
    product: p.class === null ? null : p.class === 1 ? "ladder" : "cover",
    coverUsd: p.cover / 1e6,
    printPrice: p.priceE18 === null ? null : e18ToNumber(p.priceE18),
    publishTime: p.publishTime,
    paidAt: p.blockTime,
    latencySeconds: latency,
    prover: p.prover,
    owner: p.owner,
    rule: p.rule === null ? null : (RULES[p.rule] ?? null),
  };
}

export interface SavedTotals {
  count: number;
  paidUsd: number;
  /** Median and fastest print-to-payout latency (s) over the payouts that report one. */
  medianLatency: number | null;
  fastestLatency: number | null;
  /** Distinct wallets that submitted the proofs. */
  provers: number;
}

export function savedTotals(rows: SavedRow[]): SavedTotals {
  const lat = rows
    .map((r) => r.latencySeconds)
    .filter((x): x is number => x !== null)
    .sort((a, b) => a - b);
  const mid = lat.length >> 1;
  const median = lat.length === 0 ? null : lat.length % 2 ? lat[mid]! : (lat[mid - 1]! + lat[mid]!) / 2;
  return {
    count: rows.length,
    paidUsd: rows.reduce((a, r) => a + r.coverUsd, 0),
    medianLatency: median,
    fastestLatency: lat.length ? lat[0]! : null,
    provers: new Set(rows.map((r) => r.prover).filter(Boolean)).size,
  };
}

/** "18 s", "2 min 5 s", "1 h 4 min": print-to-payout latency in words. */
export function latencyText(s: number | null): string {
  if (s === null || !Number.isFinite(s)) return "—";
  const v = Math.max(0, Math.round(s));
  if (v < 60) return `${v} s`;
  if (v < 3600) return `${Math.floor(v / 60)} min${v % 60 ? ` ${v % 60} s` : ""}`;
  return `${Math.floor(v / 3600)} h${Math.floor((v % 3600) / 60) ? ` ${Math.floor((v % 3600) / 60)} min` : ""}`;
}
