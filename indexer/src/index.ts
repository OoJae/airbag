/**
 * @airbag/indexer — ingest Airbag and pm-AMM transactions into node:sqlite and serve
 * them over HTTP. `createApp` wires the pieces; src/main.ts is the CLI.
 */
import { createHash } from 'node:crypto';

import { type AirbagEngine, airbagContext, loadAirbagEngine, programDataOf } from '@airbag/sdk';
import type { Address } from '@solana/kit';

import { AccountPoller } from './accounts.js';
import { createApi } from './api.js';
import type { IndexerConfig } from './config.js';
import { DERIVED_VERSION, Store } from './db.js';
import { DevnetFaucet } from './faucet.js';
import { Indexer, type Logger } from './ingest.js';
import { Processor } from './process.js';
import type { QueryContext } from './queries.js';
import { HttpRpc } from './rpc.js';
import type { ChainSource } from './types.js';

export * from './accounts.js';
export * from './api.js';
export * from './calibration.js';
export * from './config.js';
export * from './db.js';
export * from './decode.js';
export * from './faucet.js';
export * from './ingest.js';
export * from './json.js';
export * from './metrics.js';
export * from './odds.js';
export * from './process.js';
export * as queries from './queries.js';
export * from './rpc.js';
export * from './types.js';
export * from './weekly.js';

export interface App {
  cfg: IndexerConfig;
  store: Store;
  rpc: ChainSource;
  processor: Processor;
  poller: AccountPoller;
  indexer: Indexer;
  q: QueryContext;
  api: ReturnType<typeof createApi>;
  engine: AirbagEngine | null;
  close(): void;
}

/** What the derived tables depend on besides the raw transactions: changing any of it re-derives on open. */
export function derivedFingerprint(cfg: IndexerConfig): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: DERIVED_VERSION, ids: cfg.ids, pm: cfg.pmAmmProgram, usdc: cfg.usdcMint, builders: [...cfg.builderAuthorities].sort() }))
    .digest('hex')
    .slice(0, 16);
}

export async function createApp(
  cfg: IndexerConfig,
  o: { rpc?: ChainSource; engine?: AirbagEngine | null; now?: () => number; log?: Logger } = {},
): Promise<App> {
  const store = new Store(cfg.dbPath);
  store.setTeamWallets(cfg.teamWallets);
  const ctx = await airbagContext({ ids: cfg.ids, usdcMint: cfg.usdcMint as Address });
  const rpc =
    o.rpc ??
    new HttpRpc({ url: cfg.rpcUrl, commitment: cfg.commitment, rps: cfg.rps, maxSupportedTransactionVersion: cfg.maxSupportedTransactionVersion });
  const watchedPrograms = new Map<string, string>([
    [cfg.pmAmmProgram, 'pm-AMM'],
    [await programDataOf(cfg.pmAmmProgram as Address), 'pm-AMM ProgramData'],
    [cfg.ids.rungs, 'airbag_rungs'],
    [cfg.ids.vault, 'airbag_vault'],
    [cfg.ids.claims, 'airbag_claims'],
    [ctx.keys.rungsProgramData, 'airbag_rungs ProgramData'],
    [ctx.keys.vaultProgramData, 'airbag_vault ProgramData'],
    [await programDataOf(cfg.ids.claims), 'airbag_claims ProgramData'],
  ]);
  const processor = new Processor(store, {
    ids: cfg.ids,
    pmAmm: cfg.pmAmmProgram,
    usdcMint: cfg.usdcMint,
    keys: ctx.keys,
    builders: new Set(cfg.builderAuthorities),
    watchedPrograms,
  });
  store.retryProcessErrors();
  const fp = derivedFingerprint(cfg);
  if (store.meta('derived_fingerprint') !== fp) {
    processor.reindex();
    store.setMeta('derived_fingerprint', fp);
  }
  let engine: AirbagEngine | null = null;
  if (o.engine !== undefined) engine = o.engine;
  else {
    try {
      engine = await loadAirbagEngine();
    } catch {
      engine = null; // pool prices are then omitted from Market snapshots
    }
  }
  const poller = new AccountPoller(store, rpc, { ids: cfg.ids, keys: ctx.keys, vol: ctx.vol, engine });
  const indexer = new Indexer({ store, rpc, cfg, processor, poller, log: o.log });
  if (o.now) indexer.clock = o.now;
  const q: QueryContext = { store, keys: ctx.keys, now: o.now ?? (() => Math.floor(Date.now() / 1000)) };
  // the devnet test-token faucet: devnet only, and only with a faucet key (faucet.ts)
  const faucet = cfg.cluster === 'devnet' && cfg.faucet.keypair ? new DevnetFaucet({ rpcUrl: cfg.rpcUrl, mint: cfg.usdcMint as Address, store, cfg: cfg.faucet }) : null;
  const api = createApi({
    q,
    corsOrigin: cfg.api.corsOrigin,
    rpcStats: () => (rpc instanceof HttpRpc ? rpc.stats : null),
    cycles: () => indexer.cycles,
    faucet,
    trustProxy: cfg.faucet.trustProxy,
    engine,
    cluster: cfg.cluster,
  });
  return { cfg, store, rpc, processor, poller, indexer, q, api, engine, close: () => store.close() };
}
