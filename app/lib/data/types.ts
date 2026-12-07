/**
 * Domain types shared by every data source. Mock implementations (lib/data/mock) and the live
 * implementations (lib/data/live over @airbag/sdk) return these shapes. Live records carry the
 * on-chain integers next to the display numbers (`print`, `live`, `exact`), so anything that is
 * signed is computed from chain state, never from the display floats.
 */
import type { LivePrint } from "../chain/prints";
import type { LiveRung } from "../chain/deployment";
import type { ExactQuote } from "../chain/quote";

export type Asset = "BTC" | "SOL" | "ETH";
export type Direction = "down" | "up";
export type WindowKind = "year-end" | "weekend" | "weekly" | "event";

/** Where a number came from. Pages show this so mock data is never mistaken for live data. */
export type Provenance = "mock" | "projection" | "backtest" | "live";

export interface PriceTick {
  asset: Asset;
  price: number;
  /** Pyth confidence interval, USD. */
  conf: number;
  /** Pyth publish time (unix seconds). Pyth Core ticks once per second (oracles NOTES §0.7). */
  publishTime: number;
  /** When the tick reached the browser (ms). */
  receivedAt: number;
  source: "mock" | "pyth-push" | "hermes" | "ledger";
  /** Live only: the decoded print account this tick came from (what a buy cites). */
  print?: LivePrint;
}

/** One pm-AMM "close beyond" digital owned by Airbag's market authority PDA. */
export interface Rung {
  id: string;
  asset: Asset;
  direction: Direction;
  barrier: number;
  window: WindowKind;
  /** Window label for humans, e.g. "Year-end" or "This weekend". */
  windowLabel: string;
  createdAt: number;
  /** T, unix seconds. */
  endsAt: number;
  /** Seeded rungs are live at launch; unseeded ones are listed so the ladder is honest about scope. */
  seeded: boolean;
  /** Why an unseeded rung is not live. */
  queuedNote?: string;
  seedUsd: number;
  /** Annualised EWMA volatility × smile factor used for the anchor. */
  sigma: number;
  /** Empirical path multiplier m ≥ 1 for this asset, window and distance. */
  pathMultiplier: number;
  /** Pool price relative to the oracle anchor (the re-anchoring keeper keeps it close to 1). */
  poolSkew: number;
  eventAddOn: number;
  openCoverUsd: number;
  /** pm-AMM market account (mock: null until deployed). */
  market: string | null;
  /** Live only: keys, decoded accounts and lookup table of the rung. */
  live?: LiveRung;
}

export type SaleState =
  | "open"
  | "gate-low"
  | "gate-high"
  | "not-seeded"
  /** Live only: the level's lookup table is not rooted yet, so a buy would be dropped (docs/QA-p1.md §6.1). */
  | "warming-up"
  | "final-lock"
  | "touched"
  | "ended";

export interface LevelQuote {
  rung: Rung;
  spot: number;
  /** Signed distance from spot to barrier, as a fraction of spot. */
  distance: number;
  /** D*: oracle-anchored price of the close-beyond digital. */
  dStar: number;
  poolPrice: number;
  /** pm-AMM implied touch odds: 2 × pool price (reflection principle). */
  marketOdds: number;
  /** Empirical touch frequency: 2 × D* × m (m = touch freq ÷ 2 × close-beyond freq). */
  historicalOdds: number;
  /** Model touch probability (exact GBM reflection), for reference. */
  modelTouch: number;
  cover: number;
  premium: import("../pricing").PremiumBreakdown;
  maxFillUsd: number;
  fillable: boolean;
  sellBackUsd: number;
  saleState: SaleState;
  secondsLeft: number;
  /** Live only: the exact quote (WASM engine = the program's own math) the buy will sign. */
  exact?: ExactQuote;
  /** Live only: why the level cannot be bought right now, in words (sale gates, caps, print age). */
  blockers?: string[];
}

export type AccountKind = "cross" | "isolated";

export interface PhoenixPosition {
  id: string;
  /** Phoenix trader account PDA (["trader", authority, [0, subaccount]]). */
  traderAccount: string;
  subaccountIndex: number;
  accountKind: AccountKind;
  market: Asset;
  side: "long" | "short";
  /** Signed base size (positive long). */
  sizeBase: number;
  entryPrice: number;
  markPrice: number;
  liquidationPrice: number;
  collateralUsd: number;
  /** Maintenance margin fraction of notional (spikes/phoenix/NOTES.md §6). */
  maintenance: number;
}

export interface WalletPositions {
  authority: string;
  positions: PhoenixPosition[];
  fetchedAt: number;
  provenance: Provenance;
  /** Shown when positions are generated rather than read. */
  note?: string;
}

export type ClaimStatus = "open" | "paid" | "expired" | "sold";
export type PayoutMode = "wallet" | "phoenix";

export interface ClaimRecord {
  id: string;
  owner: string;
  rungId: string;
  asset: Asset;
  direction: Direction;
  barrier: number;
  cover: number;
  premiumUsd: number;
  boughtAt: number;
  endsAt: number;
  status: ClaimStatus;
  payoutMode: PayoutMode;
  attachedPositionId?: string;
  proofId?: string;
  simulated: boolean;
  /** Live only: on-chain details. */
  chain?: {
    claim: string;
    rung: string;
    nonce: string;
    amountInUsd: number;
    tokensOut: string;
    dstarBps: number;
    soldForUsd: number | null;
    terminalAt: number | null;
    proof: { rule: number; publishTime: number; source: string; postedSlot: string } | null;
    phoenixTrader: string | null;
  };
}

export interface BuyRequest {
  /* Mock buys only; live buys go through lib/chain/trade.ts with an ExactQuote. */
  owner: string;
  rungId: string;
  cover: number;
  maxPremiumUsd: number;
  payoutMode: PayoutMode;
  attachedPositionId?: string;
}

/** A signed print as stored in the archive index (oracles NOTES §5c). */
export interface PrintEvidence {
  /** PriceUpdateV2 account address. */
  account: string;
  /** Owner program of the account. */
  owner: string;
  /** Raw account bytes, base64. */
  bytesBase64: string;
  /** Transaction that posted it (null for demo prints). */
  postTx: string | null;
  /** True when the bytes are synthetic (demo). */
  synthetic: boolean;
  /** The signed payload behind the print, when known: VAA and Borsh MerklePriceUpdate (base64). */
  payload?: { vaaBase64: string; merkleBase64: string };
  /** The account image was rebuilt from the signed message (the account has been re-used since). */
  reconstructed?: boolean;
}

export interface ProofRecord {
  id: string;
  title: string;
  /** Demo proofs are illustrative; they are not mainnet transactions. */
  demo: boolean;
  outcome: "paid" | "rejected";
  rule: "a" | "b" | "c";
  claim: {
    id: string;
    owner: string;
    asset: Asset;
    direction: Direction;
    barrier: number;
    cover: number;
    /** Purchase time t0 (unix s). */
    t0: number;
    /** Window end T (unix s). */
    endsAt: number;
    window: WindowKind;
    payoutMode: PayoutMode;
  };
  prints: PrintEvidence[];
  prove: {
    signature: string | null;
    slot: number;
    /** Clock unix time of the prove_touch transaction. */
    clockTime: number;
    prover: string;
    bountyUsd: number;
  };
  payout: {
    toAccount: string;
    amountUsd: number;
    /** Seconds from the print's publish time to the payout transaction's block time. */
    latencySeconds: number;
  } | null;
  note?: string;
}

export interface ProofSummary {
  id: string;
  title: string;
  asset: Asset;
  direction: Direction;
  barrier: number;
  cover: number;
  outcome: "paid" | "rejected";
  rule: "a" | "b" | "c";
  latencySeconds: number | null;
  clockTime: number;
  demo: boolean;
}

export interface HistogramBin {
  label: string;
  from: number;
  to: number;
  count: number;
}

export interface CalibrationPoint {
  label: string;
  windowType: "all" | "weekend";
  horizon: string;
  fold: "A->B" | "B->A";
  /** Out-of-sample payout ÷ premium at λ = 0 (1.00 = calibrated). */
  ratio: number;
  lo: number;
  hi: number;
  nSold: number;
}

export interface ReliabilityBucket {
  /** Mean predicted touch probability in the bucket. */
  predicted: number;
  realized: number;
  n: number;
}

export interface PnlItem {
  label: string;
  usd: number;
  note?: string;
}

export interface DashboardMetrics {
  provenance: Provenance;
  provenanceNote: string;
  periodLabel: string;
  /**
   * Live only: the pricing-tables version the gates read now, and a staged one waiting for its
   * timelock. `pendingActivatesAt` is the effective ETA `activate_tables` checks
   * (`tablesActivationEta`, docs/TABLES.md V2.19 S4), not the stored `activates_at`.
   */
  tables?: { activeVersion: number; pendingVersion: number | null; pendingActivatesAt: number | null };
  wallets: { outside: number; team: number; promo: number };
  claims: { total: number; open: number; paid: number; expired: number; sold: number; avgCoverUsd: number };
  payouts: {
    count: number;
    totalUsd: number;
    medianSeconds: number;
    p95Seconds: number;
    /** The tail quantile `p95Seconds` actually holds (the indexer reports p90). Default "p95". */
    tailLabel?: string;
    latency: HistogramBin[];
  };
  reserve: {
    reserveUsd: number;
    openCoverUsd: number;
    byBucket: { label: string; openCoverUsd: number; capUsd: number }[];
  };
  volume: { feePayingUsd: number; feeFreeUsd: number };
  fees: { daoUsd: number; creatorUsd: number };
  reliability: ReliabilityBucket[];
  backtest: CalibrationPoint[];
  backtestNote: string;
  pnl: { items: PnlItem[]; vaultUsd: number; sunk: PnlItem[]; allInUsd: number };
  seedsRecoverableUsd: number;
}
