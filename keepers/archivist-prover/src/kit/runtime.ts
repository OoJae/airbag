/**
 * Assembles what every keeper needs from its config: logger, metrics, store,
 * chain, sender (with the real-funds guard), the price intake, lookup tables and
 * the price-account post box.
 */
import { join } from 'node:path';
import type { Address, KeyPairSigner } from '@solana/kit';
import { ASSET, type AssetSymbol, type Lifetime } from '@airbag/sdk';

import { AltManager } from './alts.js';
import { AltCloseout } from './closeout.js';
import { type Chain, RpcChain } from './chain.js';
import type { KitConfig } from './config.js';
import { Logger, type LogSink, consoleSink } from './log.js';
import { Registry, serveMetrics, type Route } from './metrics.js';
import { PostBox } from './postbox.js';
import { type PrintIntake, makeIntake, ownPrintAccounts } from './prints.js';
import { Sender } from './sender.js';
import { type Migration, Store } from './store.js';

export interface Runtime {
  cfg: KitConfig;
  log: Logger;
  reg: Registry;
  store: Store;
  chain: Chain;
  sender: Sender;
  intake: PrintIntake;
  alts: AltManager;
  /** Deactivates and closes this keeper's lookup tables once their rung has finished. */
  closeout: AltCloseout;
  postbox: PostBox;
  /** The key that pays and signs keeper transactions (and owns the keeper's price accounts and tables). */
  payer: KeyPairSigner;
  assetIds: number[];
  lifetime(): Promise<Lifetime>;
  keysDir: string;
  close(): void;
}

export interface RuntimeOptions {
  svc: string;
  migrations?: Migration[];
  payer: KeyPairSigner;
  /** Overrides (tests): an in-memory store, a mock/VM chain, a log sink. */
  chain?: Chain;
  pushChain?: Chain | null;
  storePath?: string;
  sink?: LogSink;
  printPlans?: boolean;
}

export function assetIdsOf(assets: AssetSymbol[]): number[] {
  return assets.map((a) => ASSET[a]);
}

export function makeRuntime(cfg: KitConfig, o: RuntimeOptions): Runtime {
  const log = new Logger(o.svc, cfg.logLevel, o.sink ?? consoleSink, { cluster: cfg.cluster });
  const reg = new Registry();
  const store = new Store(o.storePath ?? join(cfg.stateDir, `${o.svc}.sqlite`), o.migrations ?? []);
  const chain = o.chain ?? new RpcChain(cfg.rpcUrl);
  const txCounter = reg.counter('airbag_keeper_tx_total', 'Keeper transactions, by keeper, kind and result');
  let cached: { at: number; l: Lifetime } | undefined;
  const lifetime = async (): Promise<Lifetime> => {
    // a blockhash is good for ~60 s; refresh every 20 s (the VM expires it after each send)
    if (chain.kind !== 'vm' && cached && Date.now() - cached.at < 20_000) return cached.l;
    const l = await chain.latestBlockhash();
    cached = { at: Date.now(), l };
    return l;
  };
  const sender = new Sender(chain, store, log, {
    lifetime,
    dryRun: cfg.dryRun,
    guard: { cluster: cfg.cluster, envCluster: cfg.envCluster, realFundsFlag: cfg.realFundsFlag, dryRun: cfg.dryRun },
    printPlans: o.printPlans,
    txCounter,
    keeper: o.svc,
  });
  // push accounts live where Pyth posts (mainnet): a separate read-only chain unless it is the keeper's own
  // (the deployment's own print accounts, AIRBAG_CITE_PRINT_ACCOUNTS on devnet, live on the keeper's cluster)
  const pushChain = o.pushChain === null ? undefined : (o.pushChain ?? (ownPrintAccounts(cfg) || cfg.prices.printRpcUrl === cfg.rpcUrl ? chain : new RpcChain(cfg.prices.printRpcUrl)));
  // The intake's clock only ages prints (gauges, the no-print alarm, pruning). On a shared public RPC
  // (AIRBAG_INTAKE_CLOCK_MS, docs/DEVNET.md §9.1) it reads the Clock sysvar at most that often and
  // extrapolates with the local clock in between, instead of one read per second per keeper.
  const intakeClockMs = Number(process.env.AIRBAG_INTAKE_CLOCK_MS) > 0 ? Number(process.env.AIRBAG_INTAKE_CLOCK_MS) : 0;
  let clk: { at: number; t: bigint } | undefined;
  const intakeClock = async (): Promise<bigint> => {
    if (intakeClockMs > 0 && chain.kind !== 'vm' && clk && Date.now() - clk.at < intakeClockMs) return clk.t + BigInt(Math.floor((Date.now() - clk.at) / 1000));
    const t = await chain.now();
    clk = { at: Date.now(), t };
    return t;
  };
  const intake = makeIntake(cfg, pushChain, log.child({ part: 'intake' }), reg, intakeClock);
  const keysDir = join(cfg.stateDir, 'keys');
  const alts = new AltManager(chain, store, sender, log.child({ part: 'alts' }), o.payer);
  const closeout = new AltCloseout(
    { chain, store, sender, log: log.child({ part: 'closeout' }), reg, alts, authority: o.payer, keeper: o.svc, lifetime, priorityFeeMicroLamports: cfg.priorityFeeMicroLamports },
    cfg.closeout,
  );
  const postbox = new PostBox(keysDir, o.payer);
  return {
    cfg,
    log,
    reg,
    store,
    chain,
    sender,
    intake,
    alts,
    closeout,
    postbox,
    payer: o.payer,
    assetIds: assetIdsOf(cfg.assets),
    keysDir,
    lifetime,
    close() {
      store.close();
    },
  };
}

export function startMetrics(rt: Runtime, routes: Record<string, Route>, health: () => boolean) {
  return serveMetrics(rt.reg, rt.cfg.metricsPort, rt.cfg.metricsHost, routes, health);
}

export function short(a: Address | string): string {
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}
