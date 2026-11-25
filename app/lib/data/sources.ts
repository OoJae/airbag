/**
 * Data-source interfaces. Pages depend only on these. Two implementations, picked in
 * lib/data/index.ts by NEXT_PUBLIC_DATA:
 *
 * - mock (lib/data/mock): deterministic demo data; nothing is signed or sent.
 * - live (lib/data/live over lib/chain and @airbag/sdk):
 *   - PriceFeed: the deployment's Pyth PriceUpdateV2 accounts (mainnet: Pro-compatible push
 *     accounts, ~5 s cadence, spikes/oracles/NOTES.md §0.4), polled with getMultipleAccounts.
 *   - MarketData: airbag_rungs Rung accounts + pm-AMM Market accounts + vault inventory, discovered
 *     through the indexer, the manifest or getProgramAccounts; quotes from the WASM engine.
 *   - PhoenixReader: perp-api /v1/trader/state + /v1/view/trader, re-checked with Hawkeye
 *     `view_liquidation_price` by simulateTransaction (spikes/phoenix/NOTES.md §4.2).
 *   - ProofSource: paid Claim accounts and their prove transactions (signed payload included).
 *   - MetricsSource: the indexer's dashboard, else the Vault's on-chain books.
 *   - ClaimsSource: Claim accounts by owner; buys and sell-backs go through lib/chain/trade.ts.
 */
import type {
  Asset,
  BuyRequest,
  ClaimRecord,
  DashboardMetrics,
  PriceTick,
  ProofRecord,
  ProofSummary,
  Rung,
  WalletPositions,
} from "./types";
import type { GeoLocator } from "./adapters";
import type { ChainEnv } from "../chain/env";
import type { LiveHub } from "./live/hub";

export interface PriceFeed {
  /** Calls `cb` on every new print; returns an unsubscribe function. */
  subscribe(asset: Asset, cb: (tick: PriceTick) => void): () => void;
  latest(asset: Asset): PriceTick | null;
}

export interface RungFilter {
  asset?: Asset;
  window?: Rung["window"];
}

export interface MarketData {
  listRungs(filter?: RungFilter): Promise<Rung[]>;
  getRung(id: string): Promise<Rung | null>;
  /** Live: how often pages re-read rungs (pools move with every buy). */
  readonly pollMs?: number;
  /** Live: re-read every rung now (after a buy or sell-back). */
  refresh?(): Promise<void>;
}

export interface PhoenixReader {
  getPositions(authority: string): Promise<WalletPositions>;
  /** Demo wallets for the Radar's "try one" buttons. */
  sampleWallets(): { address: string; label: string }[];
}

export interface ProofSource {
  listRecent(limit?: number): Promise<ProofSummary[]>;
  getProof(id: string): Promise<ProofRecord | null>;
  /** Synchronous list for static export (`generateStaticParams`). */
  staticIds(): string[];
}

export interface MetricsSource {
  getDashboard(): Promise<DashboardMetrics>;
}

export interface ClaimsSource {
  listClaims(owner: string): Promise<ClaimRecord[]>;
  /** Mock mode only: nothing is signed or sent. Live buys go through lib/chain/trade.ts. */
  simulateBuy(req: BuyRequest, premiumUsd: number): Promise<ClaimRecord>;
  simulateSellBack(claimId: string): Promise<ClaimRecord | null>;
}

export interface DataSources {
  kind: "mock" | "live";
  env: ChainEnv;
  /** Live mode: the deployment hub (trade environment, status, feeds). */
  live?: LiveHub;
  priceFeed: PriceFeed;
  market: MarketData;
  phoenix: PhoenixReader;
  proofs: ProofSource;
  metrics: MetricsSource;
  claims: ClaimsSource;
  geo: GeoLocator;
}
