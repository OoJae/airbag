/**
 * `airbag devnet rehearse`: the whole devnet flow against a LOCAL devnet-shaped
 * validator, so the commands the lead will run on devnet have run end to end first.
 * Nothing leaves this machine.
 *
 * The rehearsal validator differs from the localnet (`airbag localnet up`) where devnet
 * differs from mainnet:
 * - the pinned dependencies carry the DEVNET deploy slots in their ProgramData headers
 *   (from the manifest's pins, else the slots read on 2026-11-25), with the mainnet ELFs
 *   (byte-identical to devnet's for the pm-AMM, Pyth and Wormhole receivers; `devnet pins`);
 * - no USDC: `devnet mint` creates dUSDC, its metadata and the pm-AMM DAO fee account;
 * - only the deployer is funded; `devnet fund` funds the roles from it;
 * - our programs are installed at genesis with the rehearsal deployer as upgrade
 *   authority (stands in for `solana program deploy`), rungs = the devnet-feature build.
 * Then: keys → pins --write → mint → bootstrap (PolicyParams::DEFAULT, recoverable_first,
 * the calibrated tables/launch-v2.json as Tables version 1) → `devnet tables` (the roll-out
 * path: the same format-v2 table as version 2, update_tables + activate_tables) → faucet → pusher (Hermes = the localnet oracle, signing with a local
 * guardian set) → the rung-factory on the Recoverable-first launch schedule → a tester
 * buys a Hit Board claim in dUSDC → archivist `once` → status. Keys, manifest and logs
 * stay under scripts/devnet/.rehearsal (git-ignored); keys/devnet and the real manifest
 * are not touched.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Address } from '@solana/kit';
import { HermesClient, PLACEHOLDER_IDS, airbagContext, rungAltAddresses } from '@airbag/sdk';
import { type CliArgs, RpcChain, loadSnapshot, persistentKeypair } from '@airbag/archivist-prover/kit';

import { buyOnce } from '../commands/buy.js';
import { tableContaining, tablesOf } from '../commands/common.js';
import { LOCAL_GUARDIANS, SLOTS_PER_EPOCH, guardianKeysFromSeed, writeGenesis } from '../localnet/genesis.js';
import { startProc, stopProc } from '../localnet/procs.js';
import { pidAlive, rpcAlive, startValidator, stopValidator } from '../localnet/validator.js';
import { initOracleState } from '../oracle/server.js';
import { stopOracle } from '../localnet/up.js';
import { repo } from '../util/paths.js';
import { devnetBootstrap, devnetFaucet, devnetKeys, devnetMint, devnetPins, devnetStatus, devnetTables } from './commands.js';
import { resolveTables, tablesBytes } from '../tables/tables.js';
import { type DevnetOptions, readManifestFile } from './env.js';
import { loadDevnetKeys } from './keys.js';
import { PROGRAM_BUILDS } from './programs.js';
import { DEVNET_SLOTS_SEEN } from './pins.js';
import { runPusher } from './pusher.js';
import { SOL } from './setup.js';

export const REHEARSAL_DIR = repo('scripts', 'devnet', '.rehearsal');
const ORACLE_PORT = 8789; // not the localnet oracle's 8788

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startRehearsalOracle(st: string): number {
  const fd = openSync(join(st, 'oracle.log'), 'a');
  // prints only (no --rpc: no pusher of its own); `devnet pusher` posts them, as it would post Hermes'
  const child = spawn(process.execPath, [repo('cli/dist/main.js'), 'oracle', 'serve', '--state', st, '--port', String(ORACLE_PORT)], { detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  writeFileSync(join(st, 'oracle.pid'), String(child.pid));
  return child.pid!;
}

export async function rehearse(base: DevnetOptions, f: CliArgs['flags']): Promise<number> {
  const st = REHEARSAL_DIR;
  const t0 = Date.now();
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), steps: [] };
  const steps = report.steps as { t: number; step: string; ok: boolean; extra?: unknown }[];
  const say = (step: string, extra?: unknown, ok = true) => {
    steps.push({ t: (Date.now() - t0) / 1000, step, ok, extra });
    base.log(`rehearsal: ${step}`, extra as Record<string, unknown> | undefined);
  };
  const save = () => writeFileSync(join(st, 'report.json'), JSON.stringify(report, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));

  // fresh state (a previous rehearsal is stopped first)
  for (const n of ['rung-factory', 'archivist-prover', 'indexer'] as const) await stopProc(st, n);
  stopOracle(st);
  stopValidator(st);
  rmSync(st, { recursive: true, force: true });
  mkdirSync(st, { recursive: true });
  const rpcUrl = 'http://127.0.0.1:8899';
  if (await rpcAlive(rpcUrl)) throw new Error(`${rpcUrl} is in use: stop the localnet first (scripts/localnet/down.sh)`);
  const o: DevnetOptions = { ...base, rpcUrl, keysDir: join(st, 'keys'), manifestPath: join(st, 'devnet.json'), allowLocal: true, dryRun: false, simulate: false };

  try {
    // 1. keys: a rehearsal deployer (stands in for keys/devnet/deployer.json) + `devnet keys`
    const deployer = await persistentKeypair(o.keysDir, 'deployer');
    await devnetKeys(o);
    const k = await loadDevnetKeys(o.keysDir);
    say('keys', { deployer: deployer.address, mint: k['usdc-mint'].address });

    // 2. genesis: devnet slots, mainnet ELFs, no USDC, only the deployer funded, our programs owned by it
    const real = readManifestFile(base.manifestPath);
    const slots = real.pins
      ? { pmAmm: real.pins.pmAmmSlot, recCore: real.pins.pins[0].slot, recPro: real.pins.pins[1].slot, whCore: real.pins.pins[2].slot, whPro: real.pins.pins[3].slot, chainlink: real.pins.pins[4].slot }
      : { ...DEVNET_SLOTS_SEEN };
    const maxSlot = Object.values(slots).reduce((a, b) => (a > b ? a : b), 0n);
    const warpSlot = (maxSlot / SLOTS_PER_EPOCH + 1n) * SLOTS_PER_EPOCH;
    const guardianSeed = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString('hex');
    const guardians = guardianKeysFromSeed(guardianSeed, LOCAL_GUARDIANS);
    const g = await writeGenesis({
      dir: join(st, 'genesis'),
      // the ELFs devnet runs: SBPF v3 (scripts/devnet/build-v3.sh; devnet refuses v0 deploys since SIMD-0500)
      rungsSo: repo(PROGRAM_BUILDS.rungs.so),
      vaultSo: repo(PROGRAM_BUILDS.vault.so),
      claimsSo: repo(PROGRAM_BUILDS.claims.so),
      deployer: deployer.address,
      usdcMint: null,
      usdcMintAuthority: deployer.address,
      fund: [{ address: deployer.address, lamports: 100n * SOL }],
      usdc: [],
      localGuardians: guardians.map((x) => x.eth),
      pinSlots: slots,
    });
    const v = await startValidator({ stateDir: st, accountsDir: g.accountsDir, extraArgs: g.args, warpSlot });
    say('validator (devnet-shaped)', { pid: v.pid, warpSlot, slots });
    await initOracleState(st, { guardianSeed, mainnetAnchors: f.offline !== true });
    startRehearsalOracle(st);
    const hermesUrl = `http://127.0.0.1:${ORACLE_PORT}`;
    for (let i = 0; i < 60 && !(await fetch(`${hermesUrl}/health`).then((r) => r.ok).catch(() => false)); i++) await sleep(250);
    say('oracle (Hermes stand-in)', { url: hermesUrl });

    // 3. the devnet commands, exactly as on devnet
    if ((await devnetPins(o, true)) !== 0) throw new Error('devnet pins refused on the rehearsal validator');
    say('pins --write');
    await devnetMint({ ...o, dryRun: true }, 10_000, true);
    await devnetMint(o, 10_000, true);
    await devnetMint(o, 10_000, true); // idempotent: nothing left to do
    say('mint (dry run, run, re-run)');
    await devnetBootstrap({ ...o, dryRun: true }, 8_000);
    await devnetBootstrap(o, 8_000);
    await devnetBootstrap(o, 8_000); // idempotent
    {
      const { getConfigDecoder, getTablesDecoder } = (await import('@airbag/sdk')).rungs;
      const c0 = await airbagContext({ ids: PLACEHOLDER_IDS, usdcMint: k['usdc-mint'].address });
      const chain0 = new RpcChain(rpcUrl, 'confirmed');
      const [cfgI, tabI] = await chain0.getAccounts([c0.keys.config, c0.tables]);
      const v1 = getTablesDecoder().decode(tabI.data).params;
      const calibrated = resolveTables('calibrated', 'calibrated');
      const same = tablesBytes(v1).sha256 === calibrated.sha256;
      say('bootstrap (dry run, run, re-run): tables v1 = the calibrated launch table', { activeTablesVersion: getConfigDecoder().decode(cfgI.data).activeTablesVersion, paramsSha256: tablesBytes(v1).sha256 }, same);
      // the roll-out path on a bootstrapped deployment (docs/TABLES.md): stage, update_tables(2), activate_tables
      await devnetTables({ ...o, dryRun: true }, { version: '2', activate: true });
      await devnetTables(o, { version: '2', activate: true });
      const [cfgI2] = await chain0.getAccounts([c0.keys.config]);
      const active = getConfigDecoder().decode(cfgI2.data).activeTablesVersion;
      say('devnet tables: v2 staged, update_tables, activate_tables', { activeTablesVersion: active }, active === 2);
    }
    const tester = await persistentKeypair(o.keysDir, 'tester');
    const chain = new RpcChain(rpcUrl, 'confirmed');
    {
      const { transferSolIx } = await import('./tokens.js');
      const { sendIxs } = await import('../localnet/bootstrap.js');
      await sendIxs(chain, deployer, [transferSolIx(deployer, tester.address, SOL)], 'SOL for the tester', 50_000, o.log);
    }
    await devnetFaucet(o, tester.address, '250');
    say('faucet 250 dUSDC → tester', { tester: tester.address });

    // 4. pusher (background) + rung-factory on the Recoverable-first launch schedule
    const ac = new AbortController();
    const pusherLog: unknown[] = [];
    report.pusherLog = pusherLog;
    const pushes = runPusher({ chain, hermes: new HermesClient({ baseUrl: hermesUrl, apiKey: 'localnet' }), payer: k.pusher, accounts: { BTC: k['print-BTC'], SOL: k['print-SOL'] }, everyS: 2, dryRun: false, signal: ac.signal, log: (m, e) => (m === 'pushing' ? undefined : pusherLog.push({ m, e })) });
    const ctx = await airbagContext({ ids: PLACEHOLDER_IDS, usdcMint: k['usdc-mint'].address });
    const env = {
      AIRBAG_CLUSTER: 'localnet', // the rehearsal genesis is local; the manifest stays devnet's shape
      AIRBAG_RPC_URL: rpcUrl,
      AIRBAG_PROGRAM_IDS: JSON.stringify(ctx.ids),
      AIRBAG_USDC_MINT: ctx.usdcMint,
      AIRBAG_KEYPAIR: join(o.keysDir, 'prover.json'),
      AIRBAG_FACTORY_KEYPAIR: join(o.keysDir, 'factory.json'),
      AIRBAG_KEEPER_KEYPAIR: join(o.keysDir, 'keeper.json'),
      AIRBAG_STATE_DIR: join(st, 'keepers'),
      HERMES_URL: hermesUrl,
      HERMES_API_KEY: 'localnet',
      AIRBAG_SCRAPE: 'false',
      AIRBAG_PUSH_READS: 'false',
      AIRBAG_PRINT_RPC_URL: rpcUrl,
    };
    const envFile = join(st, '.env.rehearsal');
    writeFileSync(envFile, Object.entries(env).map(([a, b]) => `${a}=${b}`).join('\n') + '\n', { mode: 0o600 });
    const p = await startProc('rung-factory', { stateDir: st, args: ['run', '--schedule', repo('keepers/rung-factory/config/recoverable-first.json')], env, envFile });
    say('rung-factory started (recoverable-first.json)', { log: p.log });
    const want = Number(f['grid-rungs'] ?? 8);
    const deadline = Date.now() + Number(f['grid-s'] ?? 300) * 1000;
    let ready: { address: Address; endTs: bigint; asset: number }[] = [];
    let tables = {};
    for (;;) {
      const s = await loadSnapshot(chain, { ids: ctx.ids, usdcMint: ctx.usdcMint, assets: [0, 1] });
      tables = await tablesOf(chain, [k.factory.address, k.keeper.address]);
      ready = [...s.rungs.values()].filter((r) => r.escrow && r.inventory && tableContaining(tables, rungAltAddresses(s.ctx, r.rk))).map((r) => ({ address: r.address, endTs: r.rung.endTs, asset: r.rung.asset }));
      if (ready.length >= want || Date.now() > deadline) break;
      await sleep(3_000);
    }
    say(`grid: ${ready.length} rung(s) created, seeded, escrowed, with lookup tables`, { rungs: ready.length }, ready.length > 0);
    report.rungs = ready;

    // 5. a tester buys $10 of a BTC Hit Board claim in dUSDC at the exact program price
    const btc = ready.filter((r) => r.asset === 1).sort((a, b) => Number(b.endTs - a.endTs))[0];
    if (btc) {
      let bought;
      const prevMint = process.env.AIRBAG_USDC_MINT;
      process.env.AIRBAG_USDC_MINT = ctx.usdcMint; // the CLI's buy reads the collateral from the environment on a local genesis
      for (let i = 0; i < 6; i++) {
        try {
          bought = await buyOnce({ command: 'buy', positional: [], flags: { rpc: rpcUrl, keypair: join(o.keysDir, 'tester.json'), rung: btc.address, cover: '10', print: k['print-BTC'].address, state: join(st, 'no-localnet') } });
          if (bought.ok) break;
        } catch (e) {
          bought = { ok: false, err: e instanceof Error ? e.message : String(e) };
        }
        await sleep(3_000);
      }
      if (prevMint === undefined) delete process.env.AIRBAG_USDC_MINT;
      else process.env.AIRBAG_USDC_MINT = prevMint;
      report.buy = bought;
      say('tester buy on a BTC Hit Board rung', { ok: bought?.ok, premium: (bought as { premium?: bigint })?.premium, err: bought?.ok ? undefined : (bought as { err?: string })?.err }, Boolean(bought?.ok));
    }

    // 6. archivist one round, then stop the keepers and the pusher
    const a = await startProc('archivist-prover', { stateDir: st, args: ['once'], env, envFile });
    for (let i = 0; i < 120 && pidAlive(a.pid); i++) await sleep(500);
    say('archivist-prover once', { log: a.log, tail: readFileSync(a.log, 'utf8').trim().split('\n').slice(-1)[0]?.slice(0, 300) });
    await stopProc(st, 'rung-factory');
    ac.abort();
    const posted = await pushes;
    say('pusher', { posts: posted.length, ok: posted.filter((x) => x.ok).length, failures: [...new Set(posted.filter((x) => !x.ok).map((x) => x.err?.slice(0, 160)))] });

    // 7. the indexer on the devnet manifest: ingest, and its devnet faucet route (admin key = mint authority)
    const ixEnv = {
      AIRBAG_CLUSTER: 'devnet',
      AIRBAG_DEPLOYMENT: o.manifestPath,
      AIRBAG_RPC_URL: rpcUrl,
      AIRBAG_INDEXER_DB: join(st, 'indexer.sqlite'),
      AIRBAG_INDEXER_PORT: '8790',
      AIRBAG_INDEXER_RPS: '20',
      AIRBAG_FAUCET_KEYPAIR: join(o.keysDir, 'admin.json'),
      AIRBAG_FAUCET_AMOUNT: '250',
    };
    const ix = await startProc('indexer', { stateDir: st, args: ['run'], env: ixEnv, envFile });
    const api = 'http://127.0.0.1:8790';
    for (let i = 0; i < 60 && !(await fetch(`${api}/health`).then((r) => r.ok).catch(() => false)); i++) await sleep(500);
    const stranger = await persistentKeypair(o.keysDir, 'stranger');
    const post = async () => {
      const r = await fetch(`${api}/v1/devnet/faucet`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: stranger.address }) });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    const first = await post();
    const second = await post();
    const { tokenBalance } = await import('./setup.js');
    const got = await tokenBalance(chain, stranger.address, ctx.usdcMint);
    say('indexer faucet: POST /v1/devnet/faucet twice', { first: first.status, second: second.status, secondError: second.body.error, strangerBalance: got }, first.status === 200 && second.status === 429 && got === 250_000_000n);
    await sleep(8_000);
    const dash = (await (await fetch(`${api}/v1/dashboard`)).json()) as { claims?: { total?: number }; vault?: unknown };
    say('indexer dashboard (devnet manifest)', { claims: dash.claims?.total, log: ix.log }, (dash.claims?.total ?? 0) >= 1);
    report.dashboard = dash;
    await stopProc(st, 'indexer');

    // 8. the keepers refuse to start on devnet without HERMES_API_KEY (exit 4), before any key or RPC is touched
    {
      const { spawnSync } = await import('node:child_process');
      const r = spawnSync(process.execPath, [repo('keepers/rung-factory/dist/main.js'), 'once'], { cwd: repo('keepers/rung-factory'), encoding: 'utf8', env: { PATH: process.env.PATH, AIRBAG_CLUSTER: 'devnet', AIRBAG_DEPLOYMENT: o.manifestPath } });
      say('rung-factory without HERMES_API_KEY on devnet', { exit: r.status, stderr: r.stderr.trim().slice(0, 160) }, r.status === 4);
    }

    // 9. status
    await devnetStatus(o);
    report.ok = steps.every((s) => s.ok);
    report.seconds = Math.round((Date.now() - t0) / 1000);
    return report.ok ? 0 : 1;
  } catch (e) {
    report.ok = false;
    report.error = e instanceof Error ? (e.stack ?? e.message) : String(e);
    throw e;
  } finally {
    save();
    if (f.keep !== true) {
      for (const n of ['rung-factory', 'archivist-prover', 'indexer'] as const) await stopProc(st, n);
      stopOracle(st);
      stopValidator(st);
    }
    base.log(`rehearsal report: ${join(st, 'report.json')}${f.keep === true ? ' (validator kept running: stop with `airbag devnet rehearse-stop`)' : ''}`);
    if (existsSync(join(st, 'validator.pid'))) base.log('validator still running', { pidFile: join(st, 'validator.pid') });
  }
}

export function rehearseStop(): { oracle: boolean; validator: boolean } {
  return { oracle: stopOracle(REHEARSAL_DIR), validator: stopValidator(REHEARSAL_DIR) };
}
