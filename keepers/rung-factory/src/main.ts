#!/usr/bin/env node
/**
 * rung-factory CLI.
 *
 *   rung-factory run     [--config keeper.json] [--schedule schedule.json] [--preset recoverable-first|balanced|traction] [--dry-run] [--i-understand-real-funds]
 *   rung-factory once    one intake round + one tick, then exit (with --dry-run: print every planned transaction)
 *   rung-factory plan    the schedule's wanted rungs at the cluster clock (no transactions)
 *   rung-factory status  slots, rungs and the store (JSON)
 *
 * Mainnet needs AIRBAG_CLUSTER=mainnet in the environment AND --i-understand-real-funds.
 * `run`/`once` on devnet or mainnet refuse to start without HERMES_API_KEY (exit 4).
 */
import { join } from 'node:path';
import { loadAirbagEngine } from '@airbag/sdk';
import { HermesKeyRequired, RealFundsRefused, assertHermesKey, assertMayAct, errorMessage, loadConfig, makeRuntime, operatorKey, startMetrics, stringify } from '@airbag/archivist-prover/kit';

import { type ScheduleFile, factoryOptions, readSchedule } from './config.js';
import { FACTORY_MIGRATIONS, RungFactory } from './factory.js';
import { desiredSlots } from './plan.js';
import { peakSeedUsd } from './presets.js';

const HELP = `rung-factory <run|once|plan|status> [--config keeper.json] [--schedule schedule.json] [--preset name] [--dry-run] [--i-understand-real-funds]
  run      create + seed rungs on schedule, sample σ̂, re-anchor, lock, collect, sweep, trip breakers (until SIGINT)
  once     one round, then exit; with --dry-run every planned transaction is printed and nothing is sent
  plan     the rungs the schedule wants right now (no transactions)
  status   slots and rungs (JSON)
Presets: recoverable-first (default), balanced, traction (research/montecarlo/FINDINGS_v2.md).
Environment: keepers/README.md (AIRBAG_FACTORY_KEYPAIR, AIRBAG_KEEPER_KEYPAIR, AIRBAG_SCHEDULE, AIRBAG_PRESET, ...)`;

async function main(): Promise<number> {
  const { cfg, args } = loadConfig({ section: 'factory', defaultStateDir: join(process.cwd(), '.state') });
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
  const schedPath = (args.flags.schedule as string | undefined) ?? process.env.AIRBAG_SCHEDULE;
  const sched: ScheduleFile = schedPath ? readSchedule(schedPath) : (cfg.section as ScheduleFile);
  const o = factoryOptions(sched, (args.flags.preset as string | undefined) ?? process.env.AIRBAG_PRESET);
  // AIRBAG_TICK_MS overrides the schedule's tickMs (a slower pace on a shared public RPC, docs/DEVNET.md §9.1)
  const tickEnv = Number(process.env.AIRBAG_TICK_MS);
  if (tickEnv >= 500) o.tickMs = tickEnv;
  // mirrored prints are ~3–4 s old on arrival (kit/mirror.ts): send seeds and re-anchors on prints ≤ 5 s old
  // (instead of 3 s) so they still execute inside the program's 8 s window
  if (cfg.prices.source === 'mirror' && sched.freshPrintS === undefined) o.freshPrintS = 5n;
  // D1 (docs/DEVNET.md §8.2): devnet runs the devnet-feature rungs build, whose sampler takes a print
  // up to 10 s after its grid point (mirrored prints never cross one); mainnet keeps exact crossings
  if (cfg.cluster === 'devnet' && o.vol.gridToleranceS === undefined) o.vol = { ...o.vol, gridToleranceS: 10n };
  // D2 (docs/DEVNET.md §8.2): the devnet-feature rungs re-base the sampler 10 min past a missed grid point
  if (cfg.cluster === 'devnet' && o.vol.rebaseStallS === undefined) o.vol = { ...o.vol, rebaseStallS: 600n };
  const readOnly = cfg.dryRun || cmd === 'plan' || cmd === 'status';
  const factory = await operatorKey(cfg.keys.factory ?? cfg.keys.payer, 'rung factory (AIRBAG_FACTORY_KEYPAIR)', readOnly);
  const keeper = cfg.keys.keeper ? await operatorKey(cfg.keys.keeper, 'vault keeper (AIRBAG_KEEPER_KEYPAIR)', readOnly) : factory;
  const rt = makeRuntime(cfg, { svc: 'rung-factory', migrations: FACTORY_MIGRATIONS, payer: factory, printPlans: true });
  try {
    const engine = await loadAirbagEngine();
    const f = new RungFactory(rt, keeper, engine, o);
    if (cmd === 'plan') {
      const now = await rt.chain.now().catch(() => BigInt(Math.floor(Date.now() / 1000)));
      const slots = desiredSlots(o.preset, now, o.minRemainingS, cfg.assets);
      process.stdout.write(stringify({ preset: o.preset.name, source: o.preset.source, peakSeedUsd: peakSeedUsd(o.preset), now, slots: slots.map((s) => ({ key: s.key, asset: s.asset, direction: s.direction ? 'up' : 'down', class: s.product.class, k: s.k, seedUsd: s.seedUsd, opensAt: s.window.opensAt, endTs: s.window.endTs })) }) + '\n');
      return 0;
    }
    if (cmd === 'status') {
      await f.snapshot();
      process.stdout.write(stringify(f.status()) + '\n');
      return 0;
    }
    rt.log.info('rung-factory starting', { cmd, cluster: cfg.cluster, preset: o.preset.name, rpc: cfg.rpcUrl, dryRun: cfg.dryRun, usdcMint: cfg.usdcMint, deployment: cfg.deploymentPath, factory: factory.address, keeper: keeper.address, hermes: Boolean(cfg.prices.hermesApiKey), printSource: cfg.prices.source, freshPrintS: o.freshPrintS, assets: cfg.assets });
    if (cmd === 'once') {
      await rt.intake.poll(true);
      const r = await f.tick();
      process.stdout.write(stringify({ summary: { ...r, deferred: r.deferred.length }, deferred: r.deferred, planned: rt.sender.planned.length }) + '\n');
      return 0;
    }
    if (cmd !== 'run') {
      process.stderr.write(HELP + '\n');
      return 2;
    }
    const ac = new AbortController();
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => ac.abort());
    const server = startMetrics(rt, { '/status.json': () => f.status() }, () => f.healthy());
    await f.run(ac.signal);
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
    else process.stderr.write(`rung-factory: ${errorMessage(e)}\n`);
    process.exit(e instanceof RealFundsRefused ? 3 : e instanceof HermesKeyRequired ? 4 : 1);
  },
);
