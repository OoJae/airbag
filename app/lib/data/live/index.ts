/**
 * Live implementations of the data-source interfaces, over @airbag/sdk and the chain
 * (lib/chain/*). Pages use them through lib/data/index.ts exactly like the mocks.
 */
import { address } from "@solana/kit";
import { fxToNumber } from "@airbag/sdk";
import type { ChainEnv } from "../../chain/env";
import type { LiveRung } from "../../chain/deployment";
import { claimRecord, claimsOfOwner, rungTerms } from "../../chain/claims";
import { proofFromChain, recentPaidClaims, summaryOf } from "../../chain/proofs";
import { dashboardFromIndexer } from "../../chain/indexer";
import { ASSET_BY_INDEX, usdcToNumber } from "../../chain/units";
import type { GeoLocator, GeoResult } from "../adapters";
import type { ClaimsSource, DataSources, MarketData, MetricsSource, PhoenixReader, ProofSource, RungFilter } from "../sources";
import type { ClaimRecord, DashboardMetrics, ProofRecord, ProofSummary, Rung, WalletPositions } from "../types";
import { MockGeoLocator } from "../mock/geo";
import { MockProofSource } from "../mock/proofs";
import { BACKTEST_SOURCE, BACKTEST_SPLIT, CALIBRATION_BACKTEST } from "../fixtures/calibration-backtest";
import { type HubDeps, LiveHub } from "./hub";

function utcLabel(ts: number): string {
  return new Date(ts * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** Human window label from T and the rung's product class. */
export function windowLabel(endTs: number, cls: number): string {
  const d = new Date(endTs * 1000);
  const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
  if (midnight && d.getUTCMonth() === 0 && d.getUTCDate() === 1) return "Year-end";
  if (midnight && d.getUTCDay() === 1) return cls === 0 ? "Weekend" : "Ends Monday";
  return `Ends ${utcLabel(endTs)}`;
}

export function toRung(r: LiveRung): Rung {
  const asset = ASSET_BY_INDEX[r.rung.asset] ?? "BTC";
  const vol = r.deployment.vol[r.rung.asset];
  const live = r.rung.status === 1;
  const seeded = live && r.inventory?.status === 1;
  const endsAt = Number(r.rung.endTs);
  return {
    id: r.address,
    asset,
    direction: r.rung.direction === 1 ? "up" : "down",
    barrier: Number(r.rung.barrierE8) / 1e8,
    window: r.rung.class === 1 ? "year-end" : "weekend",
    windowLabel: windowLabel(endsAt, r.rung.class),
    createdAt: Number(r.rung.createdAt),
    endsAt,
    seeded,
    queuedNote: seeded
      ? undefined
      : !live
        ? "This level has settled."
        : r.inventory
          ? "Liquidity was withdrawn at the final lock."
          : "Created but not seeded yet.",
    seedUsd: usdcToNumber(r.inventory?.seeded ?? 0n),
    sigma: vol ? Math.sqrt(Math.max(0, fxToNumber(vol.varBits))) : 0,
    pathMultiplier: 1,
    poolSkew: 1,
    eventAddOn: 0,
    openCoverUsd: usdcToNumber(r.escrow?.openCover ?? 0n),
    market: r.keys.market,
    live: r,
  };
}

/** Longest pause between rung reloads after repeated failures (e.g. a public RPC answering HTTP 429). */
export const REFRESH_MAX_BACKOFF_MS = 120_000;

export class LiveMarketData implements MarketData {
  readonly pollMs = 15_000;
  private inflight: Promise<void> | null = null;
  private failures = 0;
  private backoffUntil = 0;
  /** The last reload's error, while the rungs read before it are still shown. */
  lastError: string | null = null;

  constructor(
    private hub: Pick<LiveHub, "whenReady" | "reload" | "rungs" | "rung">,
    private readonly clock: () => number = Date.now,
  ) {}

  async listRungs(filter: RungFilter = {}): Promise<Rung[]> {
    await this.hub.whenReady();
    return this.hub.rungs.map(toRung).filter((r) => (!filter.asset || r.asset === filter.asset) && (!filter.window || r.window === filter.window));
  }

  async getRung(id: string): Promise<Rung | null> {
    await this.hub.whenReady();
    const r = this.hub.rung(id);
    return r ? toRung(r) : null;
  }

  /**
   * Re-reads every rung (after a buy or a sell-back, and on the board's poll). Never rejects: callers fire
   * and forget it. Concurrent callers share one reload. A failed reload (the public devnet RPC answers
   * HTTP 429 under load) keeps the rungs already shown and waits before the next attempt: one poll
   * interval, then twice as long after each further failure, at most 2 min; the first success resets it.
   */
  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.clock() < this.backoffUntil) return Promise.resolve();
    this.inflight = (async () => {
      try {
        await this.hub.whenReady();
        await this.hub.reload();
        this.failures = 0;
        this.backoffUntil = 0;
        this.lastError = null;
      } catch (e) {
        this.failures++;
        this.lastError = e instanceof Error ? e.message : String(e);
        this.backoffUntil = this.clock() + Math.min(REFRESH_MAX_BACKOFF_MS, this.pollMs * 2 ** (this.failures - 1));
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}

class LiveClaimsSource implements ClaimsSource {
  constructor(private hub: LiveHub) {}

  async listClaims(owner: string): Promise<ClaimRecord[]> {
    await this.hub.whenReady();
    const ctx = this.hub.ctx;
    if (!ctx) return [];
    const owned = await claimsOfOwner(this.hub.rpc, ctx, address(owner), this.hub.indexer);
    const known = new Map(this.hub.rungs.map((r) => [r.address as string, r.rung]));
    const missing = [...new Set(owned.map((o) => o.claim.rung))].filter((a) => !known.has(a));
    if (missing.length) for (const [a, r] of await rungTerms(this.hub.rpc, missing)) known.set(a, r);
    return owned
      .filter((o) => known.has(o.claim.rung))
      .map((o) => claimRecord(o, known.get(o.claim.rung)!))
      .sort((a, b) => b.boughtAt - a.boughtAt);
  }

  async simulateBuy(): Promise<ClaimRecord> {
    throw new Error("Live mode signs real transactions; simulated buys exist only in mock mode.");
  }

  async simulateSellBack(): Promise<ClaimRecord | null> {
    throw new Error("Live mode signs real transactions; simulated sell-backs exist only in mock mode.");
  }
}

class LivePhoenix implements PhoenixReader {
  constructor(private hub: LiveHub) {}
  async getPositions(authority: string): Promise<WalletPositions> {
    return this.hub.phoenix.read(address(authority));
  }
  sampleWallets() {
    return [];
  }
}

class LiveProofs implements ProofSource {
  private demo = new MockProofSource();
  constructor(private hub: LiveHub) {}

  async listRecent(limit = 10): Promise<ProofSummary[]> {
    await this.hub.whenReady();
    if (!this.hub.ctx) return [];
    const paid = await recentPaidClaims(this.hub.rpc, this.hub.ctx, this.hub.indexer, limit);
    const out: ProofSummary[] = [];
    for (const p of paid) {
      const rec = await proofFromChain(this.hub.rpc, this.hub.ctx, p.claim, this.hub.indexer);
      if (rec) out.push(summaryOf(rec));
    }
    return out;
  }

  async getProof(id: string): Promise<ProofRecord | null> {
    const demo = await this.demo.getProof(id);
    if (demo) return demo;
    await this.hub.whenReady();
    if (!this.hub.ctx) return null;
    return proofFromChain(this.hub.rpc, this.hub.ctx, address(id), this.hub.indexer);
  }

  staticIds(): string[] {
    return this.demo.staticIds();
  }
}

/** Dashboard numbers that need no indexer: the Vault's books and every rung's escrow totals. */
export function chainMetrics(hub: LiveHub): DashboardMetrics {
  const s = hub.state!;
  const v = s.vault;
  const sum = (f: (r: LiveRung) => bigint) => hub.rungs.reduce((a, r) => a + f(r), 0n);
  const total = Number(sum((r) => r.escrow?.totalClaims ?? 0n));
  const open = Number(sum((r) => BigInt(r.escrow?.openClaims ?? 0)));
  const paid = Number(sum((r) => r.escrow?.totalPaid ?? 0n));
  const expired = Number(sum((r) => r.escrow?.totalExpired ?? 0n));
  const sold = Number(sum((r) => r.escrow?.totalSold ?? 0n));
  const openCover = sum((r) => r.escrow?.openCover ?? 0n);
  const reserve = s.reserveAmount;
  const cap = (bps: bigint) => usdcToNumber((reserve * bps) / 10_000n);
  const items = [
    { label: "Loadings received", usd: usdcToNumber(v.totalPremiums), note: "the part of each premium paid into the reserve" },
    { label: "Payouts", usd: -usdcToNumber(v.totalPaid) },
    { label: "Seeds placed", usd: -usdcToNumber(v.totalSeeded) },
    { label: "Collected at settlement", usd: usdcToNumber(v.totalCollected) },
    { label: "Prover bounties", usd: -usdcToNumber(v.bountiesPaid) },
  ];
  const vaultUsd = items.reduce((a, i) => a + i.usd, 0);
  const bins = ["0–2 s", "2–4 s", "4–6 s", "6–8 s", "8–12 s", "12–20 s", "20–60 s", "60 s +"];
  const edges = [0, 2, 4, 6, 8, 12, 20, 60, Infinity];
  return {
    tables: { activeVersion: s.config.activeTablesVersion, pendingVersion: null, pendingActivatesAt: null },
    provenance: "live",
    provenanceNote:
      "Live, read from the chain: the Vault's books, the reserve balance and every rung's escrow totals. Per-claim history (payout latency, wallets, volume and fee splits, calibration) needs the indexer (NEXT_PUBLIC_INDEXER_URL); those panels stay empty until it is configured.",
    periodLabel: `Since deployment · read ${new Date(s.fetchedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`,
    wallets: { outside: 0, team: 0, promo: 0 },
    claims: { total, open, paid, expired, sold, avgCoverUsd: open > 0 ? usdcToNumber(openCover) / open : 0 },
    payouts: {
      count: paid,
      totalUsd: usdcToNumber(v.totalPaid),
      medianSeconds: 0,
      p95Seconds: 0,
      latency: bins.map((label, i) => ({ label, from: edges[i]!, to: edges[i + 1]!, count: 0 })),
    },
    reserve: {
      reserveUsd: usdcToNumber(reserve),
      openCoverUsd: usdcToNumber(v.lockedTotal),
      byBucket: [
        { label: "Weekend cover", openCoverUsd: usdcToNumber(v.lockedByClass[0] ?? 0n), capUsd: cap(v.params.classCapBps[0] ?? 0n) },
        { label: "Hit Board ladder", openCoverUsd: usdcToNumber(v.lockedByClass[1] ?? 0n), capUsd: cap(v.params.classCapBps[1] ?? 0n) },
      ],
    },
    volume: { feePayingUsd: 0, feeFreeUsd: 0 },
    fees: { daoUsd: 0, creatorUsd: usdcToNumber(v.feesSwept) },
    reliability: [],
    backtest: CALIBRATION_BACKTEST,
    backtestNote: `Real data: ${BACKTEST_SOURCE}. Two folds split at ${BACKTEST_SPLIT}; 90% CI by calendar block bootstrap. Binance spot as a proxy for Pyth.`,
    pnl: { items, vaultUsd, sunk: [], allInUsd: vaultUsd },
    seedsRecoverableUsd: usdcToNumber(sum((r) => (r.inventory && r.inventory.status === 1 ? r.inventory.seeded : 0n))),
  };
}

class LiveMetrics implements MetricsSource {
  constructor(private hub: LiveHub) {}
  async getDashboard(): Promise<DashboardMetrics> {
    if (this.hub.indexer) {
      try {
        const d = await this.hub.indexer.dashboard();
        return dashboardFromIndexer(d, this.hub.state ? chainMetrics(this.hub) : null);
      } catch {
        /* fall back to the chain */
      }
    }
    await this.hub.whenReady();
    if (!this.hub.state) throw new Error(this.hub.status.message ?? "Airbag is not deployed on this cluster");
    return chainMetrics(this.hub);
  }
}

/**
 * Geolocation from the edge (geofence-policy.md L1): NEXT_PUBLIC_GEO_URL answers
 * `{ country, region, anonymizer }` for the caller. Without it, a live build falls back to the
 * mock locator, which fails closed (unknown location) everywhere except localnet.
 */
class EdgeGeoLocator implements GeoLocator {
  constructor(
    private url: string,
    private f: typeof fetch,
  ) {}
  async locate(): Promise<GeoResult> {
    try {
      const r = await this.f(this.url, { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const j = (await r.json()) as { country?: unknown; region?: unknown; anonymizer?: unknown };
      return {
        country: typeof j.country === "string" ? j.country.toUpperCase() : null,
        region: typeof j.region === "string" ? j.region.toUpperCase() : null,
        anonymizer: j.anonymizer === true,
        source: "edge",
      };
    } catch {
      return { country: null, region: null, anonymizer: false, source: "edge" };
    }
  }
}

export function createLiveSources(env: ChainEnv, deps: Omit<HubDeps, "env"> = {}): DataSources {
  const hub = new LiveHub({ env, ...deps });
  const f = deps.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  return {
    kind: "live",
    env,
    live: hub,
    priceFeed: hub.feed,
    market: new LiveMarketData(hub),
    phoenix: new LivePhoenix(hub),
    proofs: new LiveProofs(hub),
    metrics: new LiveMetrics(hub),
    claims: new LiveClaimsSource(hub),
    geo: env.geoUrl ? new EdgeGeoLocator(env.geoUrl, f) : new MockGeoLocator(),
  };
}

export { LiveHub };
