#!/usr/bin/env node
/**
 * airbag-indexer CLI.
 *
 *   airbag-indexer run      [--once] [--no-api]   ingest (poll loop) and serve the API
 *   airbag-indexer ingest   [--once]              ingest only
 *   airbag-indexer api                            serve the API from an existing database
 *   airbag-indexer reindex                        rebuild derived tables from stored raw transactions
 *   airbag-indexer status                         print ingestion status as JSON
 *
 * Flags: --db <path> --rpc <url> --port <n> --host <h>. Everything else: environment
 * (see src/config.ts and README.md). Read-only toward the chain: no transaction is sent.
 */
import { parseArgs } from 'node:util';

import { loadConfig } from './config.js';
import { createApp } from './index.js';
import { stringify } from './json.js';
import { status } from './queries.js';

const log = (msg: string, extra: Record<string, unknown> = {}) => process.stdout.write(stringify({ t: new Date().toISOString(), msg, ...extra }) + '\n');

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      once: { type: 'boolean', default: false },
      'no-api': { type: 'boolean', default: false },
      db: { type: 'string' },
      rpc: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
    },
  });
  const cmd = positionals[0] ?? 'run';
  const base = loadConfig();
  const cfg = loadConfig(process.env, {
    dbPath: values.db,
    rpcUrl: values.rpc,
    api: { ...base.api, port: values.port ? Number(values.port) : base.api.port, host: values.host ?? base.api.host },
  });
  const app = await createApp(cfg, { log });
  const ac = new AbortController();
  // the ingest loop stops between RPC calls (src/ingest.ts); if one call hangs (30 s RPC
  // timeout), exit after a grace period anyway: every write is already a committed SQLite
  // transaction, so only the in-flight response is dropped (and re-fetched next start)
  const graceMs = Number(process.env.AIRBAG_INDEXER_SHUTDOWN_GRACE_MS ?? 5_000);
  const stop = (sig: string) => {
    log('stopping', { signal: sig, graceMs });
    ac.abort();
    setTimeout(() => {
      log('shutdown grace period over: closing the database and exiting');
      try {
        app.close();
      } finally {
        process.exit(0);
      }
    }, graceMs).unref();
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  switch (cmd) {
    case 'status':
      process.stdout.write(stringify(status(app.q), 1) + '\n');
      app.close();
      return;
    case 'reindex': {
      const n = app.processor.reindex();
      log('reindexed', { transactions: n });
      app.close();
      return;
    }
    case 'api':
    case 'run':
    case 'ingest': {
      const serve = cmd === 'api' || (cmd === 'run' && !values['no-api']);
      if (serve) {
        await new Promise<void>((r) => app.api.server.listen(cfg.api.port, cfg.api.host, r));
        log('api listening', { url: `http://${cfg.api.host}:${cfg.api.port}`, cluster: cfg.cluster, usdcMint: cfg.usdcMint });
        if (cfg.cluster === 'devnet' && cfg.faucet.keypair) log('devnet faucet on', { route: 'POST /v1/devnet/faucet', amountUsd: cfg.faucet.amountUsd, perWalletH: cfg.faucet.perWalletS / 3_600, perIpMax: cfg.faucet.perIpMax, trustProxy: cfg.faucet.trustProxy });
      }
      if (cmd !== 'api') {
        log('ingesting', { rpc: cfg.rpcUrl, db: cfg.dbPath, programs: cfg.ids, rps: cfg.rps });
        if (values.once) log('cycle', { ...(await app.indexer.cycle({ forceAccounts: true })) });
        else await app.indexer.run(ac.signal);
      }
      // `api` alone (or `run --once` with the API) serves until a signal; `run` arrives here already aborted
      if (serve && !values.once && !ac.signal.aborted) await new Promise<void>((r) => ac.signal.addEventListener('abort', () => r(), { once: true }));
      if (serve) {
        const closed = new Promise<void>((r) => app.api.server.close(() => r()));
        app.api.server.closeAllConnections(); // keep-alive clients must not hold the shutdown
        await closed;
      }
      app.close();
      log('stopped');
      return;
    }
    default:
      throw new Error(`unknown command ${cmd} (run | ingest | api | reindex | status)`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
