#!/usr/bin/env node
/**
 * archivist-prover CLI.
 *
 *   archivist-prover run      [--config f.json] [--dry-run] [--i-understand-real-funds]
 *   archivist-prover once     one intake round + one tick, then exit (with --dry-run: print the plan)
 *   archivist-prover status   chain state and print ages as JSON
 *   archivist-prover archive  [--since <ISO|unix ms>]   the public index of on-chain posts we used (JSONL)
 *
 * Environment: keepers/README.md. Mainnet needs AIRBAG_CLUSTER=mainnet AND --i-understand-real-funds.
 * `run`/`once` on devnet or mainnet refuse to start without HERMES_API_KEY (exit 4).
 */
import { join } from 'node:path';

import { Archivist, ARCHIVIST_MIGRATIONS, DEFAULT_ARCHIVIST } from './archivist/service.js';
import { HermesKeyRequired, RealFundsRefused, assertHermesKey, assertMayAct } from './kit/cluster.js';
import { loadConfig } from './kit/config.js';
import { operatorKey } from './kit/keys.js';
import { errorMessage, stringify } from './kit/log.js';
import { makeRuntime, startMetrics } from './kit/runtime.js';

const HELP = `archivist-prover <run|once|status|archive> [--config file.json] [--dry-run] [--i-understand-real-funds]
  run       stream prints, prove touches, record checkpoints, settle, expire (until SIGINT)
  once      one round, then exit; with --dry-run every planned transaction is printed, nothing is sent
  status    chain state and print ages (JSON)
  archive   the index of on-chain Pyth posts this keeper used (signatures/slots; no raw payloads)
Environment: see keepers/README.md (AIRBAG_CLUSTER, AIRBAG_RPC_URL, AIRBAG_PROGRAM_IDS, AIRBAG_KEYPAIR, HERMES_API_KEY, ...)`;

async function main(): Promise<number> {
  const { cfg, args } = loadConfig({ section: 'archivist', defaultStateDir: join(process.cwd(), '.state') });
  const cmd = args.command || 'run';
  if (cmd === 'help' || args.flags.help) {
    process.stdout.write(HELP + '\n');
    return 0;
  }
  // the real-funds guard first: before any key is read or any RPC is touched
  assertMayAct({ cluster: cfg.cluster, envCluster: cfg.envCluster, realFundsFlag: cfg.realFundsFlag, dryRun: cfg.dryRun || ['plan', 'status', 'archive'].includes(cmd) });
  // Hermes is required on devnet and mainnet (kit/cluster.ts assertHermesKey), checked before any key or RPC;
  // devnet may run on the Hermes-free mirror instead (AIRBAG_PRINT_SOURCE=mirror)
  assertHermesKey(cfg.cluster, cfg.prices.hermesApiKey, cmd, cfg.prices.source);
  const s = cfg.section as Partial<typeof DEFAULT_ARCHIVIST>;
  const payer = await operatorKey(cfg.keys.payer, 'prover (AIRBAG_KEYPAIR)', cfg.dryRun || cmd === 'status' || cmd === 'archive');
  const rt = makeRuntime(cfg, { svc: 'archivist-prover', migrations: ARCHIVIST_MIGRATIONS, payer, printPlans: true });
  try {
    if (cmd === 'archive') {
      const since = args.flags.since ? (/^\d+$/.test(String(args.flags.since)) ? Number(args.flags.since) : Date.parse(String(args.flags.since))) : 0;
      for (const p of rt.store.posts(since)) process.stdout.write(stringify(p) + '\n');
      return 0;
    }
    // AIRBAG_TICK_MS overrides the JSON section's tickMs (a slower pace on a shared public RPC, docs/DEVNET.md §9.1)
    const tickEnv = Number(process.env.AIRBAG_TICK_MS);
    const a = new Archivist(rt, { ...DEFAULT_ARCHIVIST, ...s, ...(tickEnv >= 500 ? { tickMs: tickEnv } : {}) });
    if (cmd === 'status') {
      await rt.intake.poll(true);
      await a.snapshot();
      process.stdout.write(stringify(a.status()) + '\n');
      return 0;
    }
    rt.log.info('archivist-prover starting', { cmd, cluster: cfg.cluster, rpc: cfg.rpcUrl, dryRun: cfg.dryRun, payer: payer.address, usdcMint: cfg.usdcMint, deployment: cfg.deploymentPath, hermes: Boolean(cfg.prices.hermesApiKey), printSource: cfg.prices.source, assets: cfg.assets });
    if (cmd === 'once') {
      await rt.intake.poll(true);
      const r = await a.tick();
      process.stdout.write(stringify({ summary: { ...r, proofs: r.proofs.length }, planned: rt.sender.planned.length }) + '\n');
      return 0;
    }
    if (cmd !== 'run') {
      process.stderr.write(HELP + '\n');
      return 2;
    }
    const ac = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => ac.abort());
    const server = startMetrics(rt, { '/status.json': () => a.status(), '/archive.json': () => rt.store.posts(Date.now() - 7 * 86_400_000) }, () => a.healthy());
    await a.run(ac.signal);
    server?.close();
    return 0;
  } finally {
    rt.close();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof RealFundsRefused || e instanceof HermesKeyRequired) process.stderr.write(`refused: ${e.message}\n`);
    else process.stderr.write(`archivist-prover: ${errorMessage(e)}\n`);
    process.exit(e instanceof RealFundsRefused ? 3 : e instanceof HermesKeyRequired ? 4 : 1);
  },
);
