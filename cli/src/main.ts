#!/usr/bin/env node
/**
 * airbag — the judge-facing CLI.
 *
 *   airbag prove   [--rpc URL] [--keypair FILE] [--hermes URL] [--claim ADDR] [--dry-run] [--json]
 *                  find provable touches for open claims and submit them (anyone may: no role key)
 *   airbag prove --replay [--fixture FILE]
 *                  self-contained replay: boots the mainnet-bytecode VM at the archived wick's
 *                  time, a buyer holds a claim, then YOU post the real signed Pyth print and prove
 *   airbag verify <signature> [--rpc URL] [--json]
 *                  re-check a payout's proof offline: signatures, Merkle path, quorum (WASM verifier)
 *                  and every prove_touch rule against the claim and rung
 *
 *   airbag localnet up|status|down|env       solana-test-validator with the mainnet dependency ELFs
 *   airbag oracle serve|wick                 the localnet oracle (Hermes-compatible, local guardian set)
 *   airbag devnet keys|pins|fund|mint|bootstrap|tables|faucet|status|pusher|env|rehearse
 *                                            the devnet deployment (docs/DEVNET.md); never touches mainnet
 *   airbag mainnet keys|pins|budget|status|bootstrap|deposit|sales|withdraw|canary|sigma|env|rehearse
 *                                            the mainnet launch (docs/MAINNET.md): read-only or a dry run unless
 *                                            --yes-mainnet AND the manifest's owner approval cover the command
 *   airbag tables validate|show              the calibrated pricing tables (docs/TABLES.md)
 *
 * Mainnet: `prove` refuses a mainnet RPC unless AIRBAG_CLUSTER=mainnet AND --i-understand-real-funds
 * (the keepers' guard); `airbag mainnet` sends only with --yes-mainnet and the owner approval in the
 * manifest; everything else here is read-only or localnet-only.
 */
import { parseArgs } from '@airbag/archivist-prover/kit';

import { localnetDown, localnetStatus, localnetUp, readDeployment, startGrid } from './localnet/up.js';
import { LocalOracle, ORACLE_PORT, readOracleState } from './oracle/server.js';
import { DEFAULT_STATE } from './util/paths.js';
import { stringify } from './util/json.js';

const HELP = `airbag <command>
  prove                 find touches for open claims and prove them (--rpc, --keypair, --hermes, --claim, --dry-run)
  prove --replay        replay the archived real BTC wick in the mainnet-bytecode VM and prove it yourself
  verify <signature>    re-check a payout's proof offline (--rpc)
  buy --rung ADDR --cover USD [--keypair FILE]   a wallet-mode claim at the exact program price (localnet/demo)
  localnet up [--tables suite|calibrated|FILE]|status|down|env|grid|keepers start|stop|real-prints
  oracle serve|wick     localnet oracle (--asset BTC --pct -1 --in 3 --duration 3)
  devnet keys|pins|fund|mint|bootstrap|tables|faucet|status|pusher|env|rehearse   (airbag devnet help; docs/DEVNET.md)
  mainnet keys|pins|budget|status|bootstrap|deposit|sales|withdraw|canary|sigma|env|rehearse
                        (airbag mainnet help; docs/MAINNET.md): dry run unless --yes-mainnet + the owner approval
  tables validate|show  the calibrated pricing tables: WASM validation against the calibration (docs/TABLES.md)
See docs/DEMO.md.`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const f = args.flags;
  const stateDir = (f.state as string | undefined) ?? process.env.AIRBAG_LOCALNET_STATE ?? DEFAULT_STATE;
  switch (args.command) {
    case 'localnet': {
      const sub = args.positional[0] ?? 'status';
      if (sub === 'up') {
        await localnetUp({ stateDir, offline: f.offline === true, depositUsd: f.deposit ? Number(f.deposit) : undefined, tables: f.tables as string | undefined });
        if (f['no-grid'] !== true) await startGrid(stateDir, { schedule: f.schedule as string | undefined });
        return 0;
      }
      if (sub === 'real-prints') {
        const { realPrints } = await import('./commands/realPrints.js');
        return realPrints(args);
      }
      if (sub === 'grid') {
        await startGrid(stateDir, { schedule: f.schedule as string | undefined });
        return 0;
      }
      if (sub === 'keepers') {
        const { startProc, stopProc } = await import('./localnet/procs.js');
        const action = args.positional[1] ?? 'stop';
        if (action === 'stop') {
          for (const n of ['rung-factory', 'archivist-prover', 'indexer'] as const) process.stdout.write(`${n}: ${(await stopProc(stateDir, n)) ? 'stopped' : 'not running'}\n`);
          return 0;
        }
        if (action === 'start') {
          process.stdout.write(stringify(await startProc('archivist-prover', { stateDir, args: ['run'] })) + '\n');
          await startGrid(stateDir, { schedule: f.schedule as string | undefined, expect: 0 });
          return 0;
        }
      }
      if (sub === 'status') {
        process.stdout.write(stringify(await localnetStatus(stateDir)) + '\n');
        return 0;
      }
      if (sub === 'down') {
        const { stopProc } = await import('./localnet/procs.js');
        for (const n of ['rung-factory', 'archivist-prover', 'indexer'] as const) await stopProc(stateDir, n);
        process.stdout.write(stringify(localnetDown(stateDir)) + '\n');
        return 0;
      }
      if (sub === 'env') {
        process.stdout.write(stringify(readDeployment(stateDir)) + '\n');
        return 0;
      }
      break;
    }
    case 'oracle': {
      const sub = args.positional[0] ?? 'serve';
      if (sub === 'serve') {
        const o = new LocalOracle(readOracleState(stateDir), { stateDir, rpcUrl: f.rpc as string | undefined, port: f.port ? Number(f.port) : ORACLE_PORT });
        const s = await o.start();
        await new Promise<void>((r) => {
          for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => r());
        });
        await s.close();
        return 0;
      }
      if (sub === 'wick') {
        const url = (f.oracle as string | undefined) ?? `http://127.0.0.1:${ORACLE_PORT}`;
        const r = await fetch(`${url}/admin/wick`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ asset: String(f.asset ?? 'BTC').toUpperCase(), pct: Number(f.pct ?? -1), inS: f.in ? Number(f.in) : undefined, durationS: f.duration ? Number(f.duration) : undefined, label: f.label }),
        });
        process.stdout.write((await r.text()) + '\n');
        return r.ok ? 0 : 1;
      }
      break;
    }
    case 'devnet': {
      if (args.positional[0] === 'rehearse-stop') {
        const { rehearseStop } = await import('./devnet/rehearse.js');
        process.stdout.write(stringify(rehearseStop()) + '\n');
        return 0;
      }
      const { devnetMain } = await import('./devnet/commands.js');
      return devnetMain(args);
    }
    case 'mainnet': {
      if (args.positional[0] === 'rehearse-stop') {
        const { mainnetRehearseStop } = await import('./mainnet/rehearse.js');
        process.stdout.write(stringify({ validator: mainnetRehearseStop() }) + '\n');
        return 0;
      }
      const { mainnetMain } = await import('./mainnet/commands.js');
      return mainnetMain(args);
    }
    case 'tables': {
      const { tablesMain } = await import('./tables/commands.js');
      return tablesMain(args);
    }
    case 'prove': {
      if (f.replay) {
        const { replay } = await import('./commands/replay.js');
        return replay(args);
      }
      const { prove } = await import('./commands/prove.js');
      return prove(args);
    }
    case 'buy': {
      const { buy } = await import('./commands/buy.js');
      return buy(args);
    }
    case 'verify': {
      const { verify } = await import('./commands/verify.js');
      return verify(args);
    }
    case '':
    case 'help':
      process.stdout.write(HELP + '\n');
      return 0;
  }
  process.stderr.write(HELP + '\n');
  return 2;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`airbag: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    process.exit(e?.name === 'RealFundsRefused' ? 3 : 1);
  },
);
