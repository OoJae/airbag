/**
 * Mock Phoenix reader. Real reads (not wired): GET /v1/trader/state/{authority} for every
 * subaccount, /v1/view/trader/{trader_pda} for per-position liquidation prices, cross-checked
 * with Hawkeye `view_liquidation_price` (spikes/phoenix/NOTES.md §4.2, §2).
 *
 * Liquidation prices are computed from the single-position margin identity
 * C + q(P − P_entry) = mm·|q|·P (NOTES.md §6), with mm per market from the same notes.
 */
import { base58Encode } from "../../base58";
import { PHOENIX, SNAPSHOT_MARKS } from "../../constants";
import type { PhoenixReader } from "../sources";
import type { AccountKind, Asset, PhoenixPosition, WalletPositions } from "../types";
import { bytesFor, rngFor } from "./prng";

export function liquidationPrice(side: "long" | "short", q: number, entry: number, collateral: number, mm: number): number {
  const a = Math.abs(q);
  return side === "long" ? (a * entry - collateral) / (a * (1 - mm)) : (collateral + a * entry) / (a * (1 + mm));
}

function traderPda(authority: string, sub: number): string {
  return base58Encode(bytesFor(`trader:${authority}:${sub}`));
}

function position(
  authority: string,
  id: string,
  market: Asset,
  side: "long" | "short",
  sizeAbs: number,
  entry: number,
  collateral: number,
  sub: number,
): PhoenixPosition {
  const mm = PHOENIX.maintenance[market];
  const kind: AccountKind = sub === 0 ? "cross" : "isolated";
  return {
    id,
    traderAccount: traderPda(authority, sub),
    subaccountIndex: sub,
    accountKind: kind,
    market,
    side,
    sizeBase: side === "long" ? sizeAbs : -sizeAbs,
    entryPrice: entry,
    markPrice: SNAPSHOT_MARKS[market],
    liquidationPrice: liquidationPrice(side, sizeAbs, entry, collateral, mm),
    collateralUsd: collateral,
    maintenance: mm,
  };
}

export const DEMO_WALLET = base58Encode(bytesFor("airbag-demo-wallet"));

const SAMPLES = [
  { address: base58Encode(bytesFor("radar-sample-1")), label: "Sample A · 10x BTC long" },
  { address: base58Encode(bytesFor("radar-sample-2")), label: "Sample B · 25x SOL long" },
  { address: base58Encode(bytesFor("radar-sample-3")), label: "Sample C · 9x SOL short" },
];

function demoPositions(authority: string): PhoenixPosition[] {
  return [
    position(authority, "btc-long-iso1", "BTC", "long", 0.12, 63410, 950, 1),
    position(authority, "sol-long-iso2", "SOL", "long", 120, 74.8, 560, 2),
    position(authority, "sol-short-cross", "SOL", "short", 60, 71.9, 1200, 0),
    position(authority, "eth-long-cross", "ETH", "long", 2, 1790, 600, 0),
  ];
}

function generated(authority: string): PhoenixPosition[] {
  const r = rngFor(`positions:${authority}`);
  const n = 1 + Math.floor(r() * 3);
  const out: PhoenixPosition[] = [];
  for (let i = 0; i < n; i++) {
    const market: Asset = r() < 0.5 ? "BTC" : r() < 0.8 ? "SOL" : "ETH";
    const side = r() < 0.72 ? "long" : "short";
    const lev = 3 + Math.floor(r() * 18);
    const mark = SNAPSHOT_MARKS[market];
    const entry = mark * (1 + (r() - 0.5) * 0.05);
    const notional = 500 + Math.floor(r() * 9500);
    const sizeAbs = notional / entry;
    const collateral = notional / lev;
    const sub = i === 0 && r() < 0.4 ? 0 : i + 1;
    out.push(position(authority, `${market.toLowerCase()}-${side}-${sub}`, market, side, sizeAbs, entry, collateral, sub));
  }
  return out;
}

export class MockPhoenixReader implements PhoenixReader {
  async getPositions(authority: string): Promise<WalletPositions> {
    const sample = SAMPLES.findIndex((s) => s.address === authority);
    let positions: PhoenixPosition[];
    let note: string | undefined;
    if (authority === DEMO_WALLET) {
      positions = demoPositions(authority);
    } else if (sample === 0) {
      positions = [position(authority, "btc-long-iso1", "BTC", "long", 0.3, 62880, 2050, 1)];
    } else if (sample === 1) {
      positions = [position(authority, "sol-long-iso1", "SOL", "long", 250, 73.6, 765, 1)];
    } else if (sample === 2) {
      positions = [position(authority, "sol-short-iso1", "SOL", "short", 180, 72.4, 1600, 1)];
    } else {
      positions = generated(authority);
      note =
        "Preview mode: these positions are generated for this address, not read from Phoenix. Live reads arrive with the SDK wiring.";
    }
    return { authority, positions, fetchedAt: Date.now(), provenance: "mock", note };
  }

  sampleWallets() {
    return SAMPLES;
  }
}
