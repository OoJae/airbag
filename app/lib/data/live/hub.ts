/**
 * The live data hub: one per page load. It reads the deployment manifest, the deployment's global
 * accounts and every rung, keeps the print-account price feed and the chain clock, and exposes the
 * trade environment the buy / sell-back / permission flows use. Every data source in
 * lib/data/live reads through it.
 */
import type { AirbagContext, AirbagEngine } from "@airbag/sdk";
import type { ChainEnv } from "../../chain/env";
import { type DeploymentManifest, fetchManifest, isDeployed } from "../../chain/manifest";
import { type DeploymentState, type LiveRung, type RungHint, SLOT_SECONDS, altWarmup, contextFor, discoverRungs, loadDeploymentState, loadRungs, rootedSlot } from "../../chain/deployment";
import { getEngine } from "../../chain/engine";
import { IndexerClient } from "../../chain/indexer";
import { KoraClient } from "../../chain/kora";
import { PhoenixReader } from "../../chain/phoenix";
import { AccountPriceFeed } from "../../chain/prints";
import { ChainClock } from "../../chain/clock";
import { type ChainRpc, createChainRpc } from "../../chain/rpc";
import { DEFAULT_RPC } from "../../chain/env";
import type { TradeEnv } from "../../chain/trade";

export type HubPhase = "loading" | "ready" | "not-deployed" | "error";

export interface HubStatus {
  phase: HubPhase;
  message: string | null;
  rungSource: "indexer" | "manifest" | "scan" | null;
}

export interface HubDeps {
  env: ChainEnv;
  rpc?: ChainRpc;
  /** Mainnet RPC for Hawkeye simulations (Phoenix is mainnet-only). */
  phoenixRpc?: ChainRpc | null;
  manifest?: DeploymentManifest;
  engine?: AirbagEngine;
  fetch?: typeof fetch;
}

export class LiveHub {
  readonly env: ChainEnv;
  readonly rpc: ChainRpc;
  readonly feed: AccountPriceFeed;
  readonly clock: ChainClock;
  readonly kora: KoraClient | null;
  readonly indexer: IndexerClient | null;
  readonly phoenix: PhoenixReader;
  manifest: DeploymentManifest | null = null;
  ctx: AirbagContext | null = null;
  state: DeploymentState | null = null;
  engine: AirbagEngine | null = null;
  rungs: LiveRung[] = [];
  status: HubStatus = { phase: "loading", message: null, rungSource: null };
  /** Increments on every reload or status change (React's useSyncExternalStore snapshot). */
  version = 0;
  private hints: RungHint[] = [];
  private warmupTimer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();
  private ready: Promise<void>;
  private readonly f: typeof fetch;

  constructor(d: HubDeps) {
    this.env = d.env;
    this.f = d.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
    this.rpc = d.rpc ?? createChainRpc(d.env.rpcUrl);
    this.feed = new AccountPriceFeed(this.rpc, {}, d.env.pricePollMs);
    this.clock = new ChainClock(this.rpc);
    this.kora = d.env.koraUrl ? new KoraClient(d.env.koraUrl, this.f) : null;
    this.indexer = d.env.indexerUrl ? new IndexerClient(d.env.indexerUrl, this.f) : null;
    const phoenixRpc = d.phoenixRpc !== undefined ? d.phoenixRpc : d.env.cluster === "mainnet" ? this.rpc : createChainRpc(DEFAULT_RPC.mainnet);
    this.phoenix = new PhoenixReader(d.env.perpApiUrl, phoenixRpc, this.f);
    // Static export pre-renders pages in Node: never read the chain there (no manifest URL to fetch,
    // nothing to show). Tests pass a manifest and run the hub in Node on purpose.
    this.ready = d.manifest || typeof window !== "undefined" ? this.init(d) : new Promise<void>(() => {});
  }

  private async init(d: HubDeps): Promise<void> {
    try {
      this.manifest = d.manifest ?? (await fetchManifest(this.env.manifestUrl, this.env.cluster, this.f));
      this.feed.setAccounts(this.manifest.printAccounts);
      this.engine = d.engine ?? (await getEngine());
      void this.clock.sync().catch(() => undefined);
      if (!isDeployed(this.manifest)) {
        this.setStatus({ phase: "not-deployed", message: this.manifest.note ?? `Airbag is not deployed on ${this.env.cluster}.`, rungSource: null });
        return;
      }
      this.ctx = await contextFor(this.rpc, this.manifest);
      const found = await discoverRungs(this.rpc, this.ctx, this.manifest, this.indexer);
      this.hints = found.hints;
      await this.reload();
      this.setStatus({ phase: "ready", message: null, rungSource: found.source });
    } catch (e) {
      this.setStatus({ phase: "error", message: e instanceof Error ? e.message : String(e), rungSource: null });
    }
  }

  /** Re-reads the global accounts and every rung (two batched RPC calls plus one per 100 rungs). */
  async reload(): Promise<void> {
    if (!this.ctx) return;
    this.state = await loadDeploymentState(this.rpc, this.ctx);
    // a tables roll (`update_tables` + `activate_tables`) moves the gates to another Tables account:
    // follow Config.active_tables_version, or quotes and buys would cite the superseded one
    if (this.manifest && this.state.config.activeTablesVersion !== this.ctx.tablesVersion) {
      this.ctx = await contextFor(this.rpc, this.manifest);
      this.state = await loadDeploymentState(this.rpc, this.ctx);
    }
    // rungs the factory created since the page opened (they show as "warming up" at first)
    if (this.manifest && this.status.phase === "ready") {
      try {
        const found = await discoverRungs(this.rpc, this.ctx, this.manifest, this.indexer);
        const known = new Map(this.hints.map((h) => [h.address as string, h]));
        this.hints = found.hints.map((h) => ({ ...h, alt: h.alt ?? known.get(h.address)?.alt ?? null }));
      } catch {
        /* keep the rungs already known */
      }
    }
    this.rungs = await loadRungs(this.rpc, this.state, this.hints, { scanAlts: true });
    // keep the tables found by the scan as hints: the next reload reads them instead of scanning again
    const found = new Map(this.rungs.map((r) => [r.address as string, r.alt?.address ?? null]));
    this.hints = this.hints.map((h) => ({ ...h, alt: h.alt ?? found.get(h.address) ?? null }));
    this.emit();
    this.scheduleWarmup();
  }

  /** Rungs shown but not yet offered: their lookup table is not rooted yet. */
  warming(): LiveRung[] {
    return this.rungs.filter((r) => r.warmup && !r.warmup.ready);
  }

  /**
   * Re-judges warming tables against a fresh finalized slot (one `getSlot`), so the "warming up"
   * state clears by itself about 32 slots after a rung's table was made. Returns whether anything
   * changed (and then notifies the page).
   */
  async refreshWarmup(): Promise<boolean> {
    const warm = this.warming();
    if (!warm.length) return false;
    const root = await rootedSlot(this.rpc);
    if (root === null) return false;
    let changed = false;
    for (const r of warm) {
      const w = altWarmup(r.warmup!.lastExtendedSlot, root);
      if (w.ready !== r.warmup!.ready || w.slotsLeft !== r.warmup!.slotsLeft) changed = true;
      r.warmup = w;
    }
    if (changed) this.emit();
    return changed;
  }

  /** In the browser: re-check warming tables about every second until none is left. */
  private scheduleWarmup(): void {
    if (typeof window === "undefined" || this.warmupTimer || !this.warming().length) return;
    const next = Math.min(2_000, Math.max(800, Math.min(...this.warming().map((r) => r.warmup!.slotsLeft)) * SLOT_SECONDS * 1000));
    this.warmupTimer = setTimeout(() => {
      this.warmupTimer = null;
      void this.refreshWarmup()
        .catch(() => false)
        .then(() => this.scheduleWarmup());
    }, next);
  }

  whenReady(): Promise<void> {
    return this.ready;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit() {
    this.version++;
    this.listeners.forEach((cb) => cb());
  }

  private setStatus(s: HubStatus) {
    this.status = s;
    this.emit();
  }

  rung(address: string): LiveRung | null {
    return this.rungs.find((r) => r.address === address) ?? null;
  }

  /** The environment the trade flows need; null until the deployment is loaded. */
  trade(): TradeEnv | null {
    if (!this.ctx || !this.engine || !this.manifest) return null;
    return { rpc: this.rpc, engine: this.engine, ctx: this.ctx, feed: this.feed, clock: this.clock, kora: this.kora, manifest: this.manifest };
  }
}
