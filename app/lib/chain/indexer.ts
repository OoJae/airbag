/**
 * Client of the Airbag indexer (indexer/, `node:http` API; routes and shapes from indexer/src/api.ts
 * and indexer/src/queries.ts), used when NEXT_PUBLIC_INDEXER_URL is set:
 *
 * | route | what the app takes from it |
 * |---|---|
 * | `GET /v1/rungs?limit=` | `rungs[].rung`: the rung addresses (their accounts are then read on-chain) |
 * | `GET /v1/claims?owner=&limit=` | `claims[].claim`: a wallet's claim addresses (re-read on-chain) |
 * | `GET /v1/payouts?limit=` | `claim`, `signature`, `slot`, `block_time`, `rung`, `owner`, `prover`, `latency_s`; the Saved wall also takes `asset`, `direction`, `barrier_e8`, `class`, `cover`, `rule`, `price_e18`, `publish_time` (`payouts`) |
 * | `GET /v1/verify/<claim>` | `print.{vaaHex, messageHex, merkleProof, publishTime}`: the signed payload of a proof whose print was posted in another transaction |
 * | `GET /v1/dashboard` | claims, vault, pm-AMM volume and fees, payout latency, calibration (mapped to DashboardMetrics); `tables`, the active pricing-tables version |
 * | `GET /v1/tables` | the pricing tables the indexer read: `activeVersion`, `active`, `pending` (staged above it), roll events (`tables`) |
 * | `POST /v1/devnet/faucet` | devnet only: test dUSDC for the connected wallet (`devnetFaucet`) |
 *
 * The app treats every answer as a hint: claims and rungs are re-read on-chain before anything is
 * shown or signed, and a signed payload is verified in WASM against the router set and tied
 * field-by-field to the account the program read. A wrong indexer can hide data but cannot make
 * the app sign a wrong transaction or show a forged proof as valid.
 */
import type { DashboardMetrics, HistogramBin } from "../data/types";

export interface IndexedProof {
  claim: string;
  signature: string;
  slot: number;
  blockTime: number;
  rung: string | null;
  owner: string | null;
  prover: string | null;
  latencySeconds: number | null;
}

/** One row of `/v1/payouts` (indexer/src/queries.ts `payouts`: the `payouts` table joined to its rung). */
export interface IndexedPayout {
  claim: string;
  /** The prove transaction that paid the claim. */
  signature: string;
  slot: number;
  /** Block time of the payout (unix s); null when the node did not report one. */
  blockTime: number | null;
  owner: string | null;
  rung: string | null;
  prover: string | null;
  /** Cover paid, USDC base units. */
  cover: number;
  /** Proof rule: 0 = (a) a single print, 1 = (b), 2 = (c). */
  rule: number | null;
  /** The touching print: its publish time (unix s) and its price × 1e18 (decimal string). */
  publishTime: number | null;
  priceE18: string | null;
  /** Payout block time minus the print's publish time (s), as the indexer computed it. */
  latencySeconds: number | null;
  /** The rung's terms: asset index (SDK `ASSET`), 0 down / 1 up, barrier × 1e8, 0 cover / 1 ladder. */
  asset: number | null;
  direction: number | null;
  barrierE8: number | null;
  class: number | null;
}

export interface IndexedPrint {
  vaaHex: string;
  messageHex: string;
  merkleProof: string[];
  publishTime: number;
  signature: string | null;
}

/** `/v1/dashboard` as indexer/src/queries.ts `dashboard()` returns it (the fields the app maps). */
export interface IndexerDashboard {
  claims: {
    total: number;
    byStatus: { open: number; paid: number; expired: number; sold: number };
    coverSold: number;
    paidCover: number;
    outsideBuyers: number;
    teamBuyers: number;
  };
  vault: { reserveUsdc: number | null; lockedTotal: number | null };
  pmAmm: { fee_paying_usdc?: number; fee_free_tokens?: number; fees?: Record<string, number> };
  latency: { n: number; seconds: { p50: number | null; p90: number | null }; histogram: { le: number; count: number }[] };
  calibration: { resolved: number; meanPredicted: number | null; realizedRate: number | null };
  /** Absent from indexers built before the tables roll was followed (2026-11-25). */
  tables?: IndexerTablesSummary;
}

/** The `tables` summary of `/v1/status` and `/v1/dashboard` (indexer/src/queries.ts `tablesSummary`). */
export interface IndexerTablesSummary {
  /** `Config.active_tables_version` as the indexer's last account sweep read it. */
  activeVersion: number | null;
  activeAddress: string | null;
  /** The lowest staged version above the active one, and its stored `activates_at` (unix seconds). */
  pendingVersion: number | null;
  pendingActivatesAt: number | null;
  /**
   * When `activate_tables` will accept it: `max(activates_at, staged_at + timelock_s)` once a
   * version is active (SDK `tablesActivationEta`, docs/TABLES.md V2.19 S4). What the app shows.
   * Absent from indexers built before 2026-12-06.
   */
  pendingEffectiveActivatesAt?: number | null;
}

export interface IndexerTablesVersion {
  version: number;
  address: string;
  status: "staged" | "active" | "superseded" | "cancelled" | null;
  stagedAt: number | null;
  /** The stored `Tables.activates_at`; a version staged before the first activation stores less than its real ETA. */
  activatesAt: number | null;
  /** Staged versions: the ETA `activate_tables` checks under the current Config (V2.19 S4); absent from older indexers. */
  effectiveActivatesAt?: number | null;
  slot: number | null;
  /** Decoded `TablesParams` (wide integers as decimal strings); only on `active` and `pending`. */
  params?: Record<string, unknown> | null;
}

/** `/v1/tables` (indexer/src/queries.ts `tablesReport`). */
export interface IndexerTables {
  activeVersion: number | null;
  /** `Config.params.timelock_s` (decimal string) the effective ETAs use; absent from older indexers. */
  timelockS?: string | null;
  active: IndexerTablesVersion | null;
  pending: IndexerTablesVersion[];
  versions: IndexerTablesVersion[];
  history: { event: string; version: number; activatesAt?: number; slot: number; blockTime: number | null; signature: string }[];
}

export class IndexerClient {
  constructor(
    private readonly base: string,
    private readonly f: typeof fetch = (...a: Parameters<typeof fetch>) => globalThis.fetch(...a),
  ) {}

  private async get<T>(path: string): Promise<T> {
    const res = await this.f(`${this.base}${path}`, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`indexer ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async rungs(): Promise<string[]> {
    const r = await this.get<{ rungs?: { rung?: unknown }[] }>("/v1/rungs?limit=1000");
    return (r.rungs ?? []).map((x) => x.rung).filter((a): a is string => typeof a === "string");
  }

  async claimsOf(owner: string): Promise<string[]> {
    const r = await this.get<{ claims?: { claim?: unknown }[] }>(`/v1/claims?owner=${encodeURIComponent(owner)}&limit=500`);
    return (r.claims ?? []).map((c) => c.claim).filter((a): a is string => typeof a === "string");
  }

  async proofs(limit = 20): Promise<IndexedProof[]> {
    const r = await this.get<{ payouts?: Record<string, unknown>[] }>(`/v1/payouts?limit=${limit}`);
    const num = (v: unknown) => (typeof v === "number" ? v : null);
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    return (r.payouts ?? [])
      .filter((p) => typeof p.claim === "string" && typeof p.signature === "string")
      .map((p) => ({
        claim: p.claim as string,
        signature: p.signature as string,
        slot: num(p.slot) ?? 0,
        blockTime: num(p.block_time) ?? 0,
        rung: str(p.rung),
        owner: str(p.owner),
        prover: str(p.prover),
        latencySeconds: num(p.latency_s),
      }));
  }

  /** Every payout the indexer has seen, newest first (`/v1/payouts`, at most 500 per page). */
  async payouts(limit = 200, offset = 0): Promise<IndexedPayout[]> {
    const r = await this.get<{ payouts?: Record<string, unknown>[] }>(`/v1/payouts?limit=${limit}&offset=${offset}`);
    return (r.payouts ?? []).map(parsePayout).filter((p): p is IndexedPayout => p !== null);
  }

  /** The signed payload of a paid claim's print, when the indexer has it. */
  async signedPrint(claim: string): Promise<IndexedPrint | null> {
    const r = await this.get<{ print?: Record<string, unknown> | null }>(`/v1/verify/${encodeURIComponent(claim)}`);
    const p = r.print;
    if (!p || typeof p.vaaHex !== "string" || typeof p.messageHex !== "string" || !Array.isArray(p.merkleProof)) return null;
    return {
      vaaHex: p.vaaHex,
      messageHex: p.messageHex,
      merkleProof: (p.merkleProof as unknown[]).filter((x): x is string => typeof x === "string"),
      publishTime: Number(p.publishTime),
      signature: typeof p.signature === "string" ? p.signature : null,
    };
  }

  /**
   * Devnet only: the indexer's test-token faucet (`POST /v1/devnet/faucet`, indexer/src/faucet.ts) creates the
   * wallet's account for the deployment's test collateral (dUSDC) and mints a fixed grant, at most once a day.
   * The answer is a hint like any other: balances are re-read on-chain.
   */
  async devnetFaucet(wallet: string): Promise<{ amount: bigint; signature: string }> {
    const res = await this.f(`${this.base}/v1/devnet/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ wallet }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: unknown; amount?: unknown; signature?: unknown };
    if (!res.ok) throw new Error(typeof body.error === "string" ? body.error : `faucet: HTTP ${res.status}`);
    if (typeof body.signature !== "string" || typeof body.amount !== "string" || !/^\d+$/.test(body.amount)) throw new Error("faucet: unexpected answer");
    return { amount: BigInt(body.amount), signature: body.signature };
  }

  dashboard(): Promise<IndexerDashboard> {
    return this.get<IndexerDashboard>("/v1/dashboard");
  }

  /** The pricing tables the indexer follows (a hint: the app's own quotes read Config and Tables on-chain). */
  async tables(): Promise<IndexerTables> {
    const r = await this.get<Partial<IndexerTables>>("/v1/tables");
    const v = r.activeVersion;
    return {
      activeVersion: typeof v === "number" ? v : null,
      timelockS: typeof r.timelockS === "string" ? r.timelockS : null,
      active: r.active && typeof r.active.version === "number" ? r.active : null,
      pending: Array.isArray(r.pending) ? r.pending : [],
      versions: Array.isArray(r.versions) ? r.versions : [],
      history: Array.isArray(r.history) ? r.history : [],
    };
  }
}

/** A `/v1/payouts` row in the app's shape; null when it lacks the claim or the signature. */
export function parsePayout(p: Record<string, unknown>): IndexedPayout | null {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  if (typeof p.claim !== "string" || typeof p.signature !== "string") return null;
  return {
    claim: p.claim,
    signature: p.signature,
    slot: num(p.slot) ?? 0,
    blockTime: num(p.block_time),
    owner: str(p.owner),
    rung: str(p.rung),
    prover: str(p.prover),
    cover: num(p.cover) ?? 0,
    rule: num(p.rule),
    publishTime: num(p.publish_time),
    priceE18: typeof p.price_e18 === "string" && /^-?\d+$/.test(p.price_e18) ? p.price_e18 : null,
    latencySeconds: num(p.latency_s),
    asset: num(p.asset),
    direction: num(p.direction),
    barrierE8: num(p.barrier_e8),
    class: num(p.class),
  };
}

/** Cumulative `{ le, count }` buckets → disjoint histogram bins. */
export function latencyBins(hist: { le: number; count: number }[], n: number): HistogramBin[] {
  const out: HistogramBin[] = [];
  let prevLe = 0;
  let prevCount = 0;
  for (const b of hist) {
    out.push({ label: `${prevLe}–${b.le} s`, from: prevLe, to: b.le, count: Math.max(0, b.count - prevCount) });
    prevLe = b.le;
    prevCount = b.count;
  }
  out.push({ label: `${prevLe} s +`, from: prevLe, to: Infinity, count: Math.max(0, n - prevCount) });
  return out.filter((b, i, all) => b.count > 0 || i < 8 || all.slice(i).some((x) => x.count > 0));
}

/**
 * The indexer's dashboard in the app's shape. Panels the indexer does not report (vault P&L lines,
 * per-class reserve buckets) come from the on-chain view when it is available.
 */
export function dashboardFromIndexer(d: IndexerDashboard, chain: DashboardMetrics | null): DashboardMetrics {
  const usd = (v: number | null | undefined) => (v ?? 0) / 1e6;
  const c = d.claims;
  const fees = d.pmAmm.fees ?? {};
  const cal = d.calibration;
  return {
    provenance: "live",
    provenanceNote:
      "Live, from the indexer (every Airbag transaction decoded, wallets classed as outside or team) with the vault’s on-chain books. Fee-free volume is in outcome tokens, not USDC.",
    periodLabel: "Since deployment (indexer)",
    wallets: { outside: c.outsideBuyers, team: c.teamBuyers, promo: 0 },
    claims: { total: c.total, ...c.byStatus, avgCoverUsd: c.total ? usd(c.coverSold) / c.total : 0 },
    payouts: {
      count: c.byStatus.paid,
      totalUsd: usd(c.paidCover),
      medianSeconds: d.latency.seconds.p50 ?? 0,
      p95Seconds: d.latency.seconds.p90 ?? 0,
      tailLabel: "p90",
      latency: latencyBins(d.latency.histogram, d.latency.n),
    },
    reserve: {
      reserveUsd: usd(d.vault.reserveUsdc),
      openCoverUsd: usd(d.vault.lockedTotal),
      byBucket: chain?.reserve.byBucket ?? [],
    },
    volume: { feePayingUsd: usd(d.pmAmm.fee_paying_usdc), feeFreeUsd: usd(d.pmAmm.fee_free_tokens) },
    fees: { daoUsd: usd(fees.pm_dao), creatorUsd: usd(fees.pm_creator) },
    reliability: cal.resolved > 0 && cal.meanPredicted !== null && cal.realizedRate !== null ? [{ predicted: cal.meanPredicted, realized: cal.realizedRate, n: cal.resolved }] : [],
    backtest: chain?.backtest ?? [],
    backtestNote: chain?.backtestNote ?? "",
    pnl: chain?.pnl ?? { items: [], vaultUsd: 0, sunk: [], allInUsd: 0 },
    seedsRecoverableUsd: chain?.seedsRecoverableUsd ?? 0,
    // the chain's own Config wins over the indexer's last sweep; the staged version is the indexer's
    tables:
      chain?.tables || d.tables?.activeVersion != null
        ? {
            activeVersion: chain?.tables?.activeVersion ?? d.tables!.activeVersion!,
            pendingVersion: d.tables?.pendingVersion ?? null,
            // the effective ETA (V2.19 S4); an indexer that predates it reports only the stored one
            pendingActivatesAt: d.tables?.pendingEffectiveActivatesAt ?? d.tables?.pendingActivatesAt ?? null,
          }
        : undefined,
  };
}
