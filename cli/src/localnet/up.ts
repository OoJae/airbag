/**
 * `airbag localnet up`: keys → genesis → solana-test-validator → localnet oracle →
 * on-chain bootstrap → the dotenv file the keepers' smoke scripts read
 * (keepers/README.md "Localnet": scripts/localnet/.env.localnet).
 *
 * Everything lives under the git-ignored state directory (default
 * scripts/localnet/.state): throwaway keypairs, the generated genesis accounts,
 * the ledger, logs, the oracle state and the keepers' SQLite files.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Address, KeyPairSigner } from '@solana/kit';
import { PLACEHOLDER_IDS, USDC_MINT, airbagContext, ata } from '@airbag/sdk';
import { RpcChain, persistentKeypair } from '@airbag/archivist-prover/kit';

import { type OracleStateFile, ORACLE_PORT, initOracleState } from '../oracle/server.js';
import { LOCAL_GUARDIANS, guardianKeysFromSeed, writeGenesis } from './genesis.js';
import { bootstrap, type TxRecord } from './bootstrap.js';
import { LOCALNET_POLICY } from './params.js';
import { rpcAlive, rpcCall, startValidator, stopValidator, pidAlive } from './validator.js';
import { LOCALNET_DIR, repo } from '../util/paths.js';
import { resolveTables } from '../tables/tables.js';

export const ROLES = ['deployer', 'admin', 'guardian', 'factory', 'keeper', 'prover', 'treasury', 'usdc-mint', 'oracle', 'alice', 'bob', 'carol'] as const;
export type Role = (typeof ROLES)[number];
const SOL = 1_000_000_000n;
const USD = 1_000_000n;

export interface Deployment {
  schema: 1;
  createdAt: string;
  rpcUrl: string;
  oracleUrl: string;
  genesisHash: string;
  programIds: typeof PLACEHOLDER_IDS;
  usdcMint: Address;
  keys: Record<Role, Address>;
  keyFiles: Record<Role, string>;
  usdc: Partial<Record<Role, Address>>;
  localGuardianSet: { index: number; address: Address; keys: string[] };
  printAccounts: Record<string, Address>;
  policy: typeof LOCALNET_POLICY;
  /** Tables version 1 (format v2): `suite` or a generated file (repo-relative), and the sha256 of its Borsh bytes. */
  tables?: { source: string; paramsSha256: string };
  deposit: string;
  rungsSo: string;
  bootstrap: TxRecord[];
}

export async function loadKeys(stateDir: string): Promise<Record<Role, KeyPairSigner>> {
  const out = {} as Record<Role, KeyPairSigner>;
  for (const r of ROLES) out[r] = await persistentKeypair(join(stateDir, 'keys'), r);
  return out;
}

export function readDeployment(stateDir: string): Deployment {
  const f = join(stateDir, 'deployment.json');
  if (!existsSync(f)) throw new Error(`no localnet deployment at ${f}: run scripts/localnet/up.sh first`);
  return JSON.parse(readFileSync(f, 'utf8')) as Deployment;
}

export interface UpOptions {
  stateDir: string;
  rpcPort?: number;
  oraclePort?: number;
  /** Do not read anchors from mainnet (no network at all). */
  offline?: boolean;
  /** Team deposit in USD (default 8,000: Recoverable-first $3K reserve + $4K peak seeds + demo rungs). */
  depositUsd?: number;
  /**
   * Tables version 1 (format v2): `suite` (default: the VM suite's flat tables, which the demo's
   * timings and fixtures assume), `calibrated` (tables/launch-v2.json) or a generated file (docs/TABLES.md).
   */
  tables?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

const defaultLog = (msg: string, extra?: Record<string, unknown>) => process.stdout.write(`[localnet] ${msg}${extra ? ' ' + JSON.stringify(extra, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)) : ''}\n`);

/** Spawns `airbag oracle serve` detached; returns its pid once /health answers. */
export async function startOracle(stateDir: string, rpcUrl: string, port: number): Promise<number> {
  const url = `http://127.0.0.1:${port}`;
  const log = join(stateDir, 'oracle.log');
  const fd = openSync(log, 'a');
  const child = spawn(process.execPath, [repo('cli/dist/main.js'), 'oracle', 'serve', '--state', stateDir, '--rpc', rpcUrl, '--port', String(port)], { detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  writeFileSync(join(stateDir, 'oracle.pid'), String(child.pid));
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${url}/health`)).ok) return child.pid!;
    } catch {
      /* not yet */
    }
    if (!pidAlive(child.pid!)) throw new Error(`oracle exited; see ${log}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`oracle did not answer on ${url}; see ${log}`);
}

export function stopOracle(stateDir: string): boolean {
  const f = join(stateDir, 'oracle.pid');
  if (!existsSync(f)) return false;
  const pid = Number(readFileSync(f, 'utf8'));
  rmSync(f);
  if (!pidAlive(pid)) return false;
  process.kill(pid, 'SIGTERM');
  return true;
}

export async function localnetUp(o: UpOptions): Promise<Deployment> {
  const log = o.log ?? defaultLog;
  const st = o.stateDir;
  const rpcUrl = `http://127.0.0.1:${o.rpcPort ?? 8899}`;
  const oracleUrl = `http://127.0.0.1:${o.oraclePort ?? ORACLE_PORT}`;
  const rungsSo = join(LOCALNET_DIR, '.build/sbf/airbag_rungs.so');
  if (!existsSync(rungsSo)) throw new Error(`${rungsSo} missing: scripts/localnet/build-sbf.sh builds airbag_rungs with the devnet feature`);
  for (const p of ['target/deploy/airbag_vault.so', 'target/deploy/airbag_claims.so']) if (!existsSync(repo(p))) throw new Error(`${p} missing: build the programs (docs/SBF_BUILD.md §2)`);

  // fresh state (keys are kept: they are throwaways, and keeping them keeps wallet addresses stable)
  const { stopProc } = await import('./procs.js');
  for (const n of ['rung-factory', 'archivist-prover', 'indexer'] as const) await stopProc(st, n);
  stopOracle(st);
  stopValidator(st);
  for (const d of ['genesis', 'ledger', 'keepers', 'logs', 'cli', 'oracle.json', 'deployment.json', 'rungs.json', 'demo']) rmSync(join(st, d), { recursive: true, force: true });
  mkdirSync(st, { recursive: true });
  const keys = await loadKeys(st);
  const pub = Object.fromEntries(ROLES.map((r) => [r, keys[r].address])) as Record<Role, Address>;

  // guardian keys for this localnet only
  const guardianSeed = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString('hex');
  const guardians = guardianKeysFromSeed(guardianSeed, LOCAL_GUARDIANS);

  // the localnet's collateral is USDC at its mainnet address, minted by a local key (genesis.ts)
  const ctx = await airbagContext({ ids: PLACEHOLDER_IDS, usdcMint: USDC_MINT });
  const fund: { address: Address; lamports: bigint }[] = [
    ...ROLES.filter((r) => r !== 'usdc-mint').map((r) => ({ address: pub[r], lamports: ['alice', 'bob', 'carol'].includes(r) ? 10n * SOL : 1_000n * SOL })),
    // pm-AMM market rent (~0.0392 SOL per market) is paid by MarketAuthority; LpPosition rent by VaultAuthority (INTERFACE.md §2)
    { address: ctx.keys.marketAuthority, lamports: 20n * SOL },
    { address: ctx.keys.vaultAuthority, lamports: 10n * SOL },
  ];
  const depositUsd = BigInt(o.depositUsd ?? 8_000);
  const usdcBalances: { owner: Address; amount: bigint }[] = [
    { owner: pub.admin, amount: (depositUsd + 2_000n) * USD }, // the team wallet
    { owner: pub.treasury, amount: 0n },
    { owner: pub.prover, amount: 0n },
    { owner: pub.keeper, amount: 0n },
    { owner: pub.alice, amount: 1_000n * USD },
    { owner: pub.bob, amount: 1_000n * USD },
    { owner: pub.carol, amount: 0n },
  ];
  log('writing genesis', { accounts: 'mainnet ELFs + dumped oracle accounts + local USDC/guardian set' });
  const g = await writeGenesis({
    dir: join(st, 'genesis'),
    rungsSo,
    vaultSo: repo('target/deploy/airbag_vault.so'),
    claimsSo: repo('target/deploy/airbag_claims.so'),
    deployer: pub.deployer,
    usdcMint: ctx.usdcMint,
    usdcMintAuthority: pub['usdc-mint'],
    fund,
    usdc: usdcBalances,
    localGuardians: guardians.map((x) => x.eth),
  });
  log('starting solana-test-validator', { files: g.files, rpcUrl });
  const v = await startValidator({ stateDir: st, accountsDir: g.accountsDir, extraArgs: g.args, rpcPort: o.rpcPort });
  const genesisHash = await rpcCall<string>(v.rpcUrl, 'getGenesisHash');
  log('validator up', { pid: v.pid, genesisHash, log: v.log });

  const ost: OracleStateFile = await initOracleState(st, { guardianSeed, mainnetAnchors: !o.offline });
  log('oracle state', { anchors: ost.anchors, source: ost.anchorSource });
  await startOracle(st, rpcUrl, o.oraclePort ?? ORACLE_PORT);
  log('localnet oracle up', { url: oracleUrl });

  const chain = new RpcChain(rpcUrl, 'confirmed');
  const tables = resolveTables(o.tables, 'suite');
  log('tables v1', { source: tables.source, paramsSha256: tables.sha256 });
  const records = await bootstrap({
    chain,
    ctx,
    keys: { deployer: keys.deployer, admin: keys.admin, guardian: keys.guardian, factory: keys.factory, keeper: keys.keeper, treasuryOwner: keys.treasury },
    deposit: depositUsd * USD,
    policy: LOCALNET_POLICY,
    tables: tables.params,
    log,
  });

  // wait for the pusher's first Full prints
  let printAccounts: Record<string, Address> = {};
  for (let i = 0; i < 40; i++) {
    const s = (await (await fetch(`${oracleUrl}/state.json`)).json()) as { printAccounts: Record<string, Address> };
    printAccounts = s.printAccounts;
    const accs = Object.values(printAccounts).length ? await chain.getAccounts(Object.values(printAccounts)) : [];
    if (accs.length >= 2 && accs.every((a) => a.exists)) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  const usdc: Partial<Record<Role, Address>> = {};
  for (const r of ['admin', 'treasury', 'prover', 'keeper', 'alice', 'bob', 'carol'] as Role[]) usdc[r] = await ata(pub[r], ctx.usdcMint);
  const keyFiles = Object.fromEntries(ROLES.map((r) => [r, join(st, 'keys', `${r}.json`)])) as Record<Role, string>;
  const dep: Deployment = {
    schema: 1,
    createdAt: new Date().toISOString(),
    rpcUrl,
    oracleUrl,
    genesisHash,
    programIds: ctx.ids,
    usdcMint: ctx.usdcMint,
    keys: pub,
    keyFiles,
    usdc,
    localGuardianSet: { index: ost.guardianSetIndex, address: g.localGuardianSet, keys: guardians.map((x) => Buffer.from(x.eth).toString('hex')) },
    printAccounts,
    policy: LOCALNET_POLICY,
    tables: { source: tables.source.replace(repo('') + '/', ''), paramsSha256: tables.sha256 },
    deposit: String(depositUsd * USD),
    rungsSo,
    bootstrap: records,
  };
  writeFileSync(join(st, 'deployment.json'), JSON.stringify(dep, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
  writeFileSync(join(st, 'program-ids.json'), JSON.stringify(PLACEHOLDER_IDS, null, 1));
  writeEnv(st, dep);
  log('bootstrap done', { txs: records.length, printAccounts, env: join(LOCALNET_DIR, '.env.localnet') });
  return dep;
}

/** The keepers' localnet contract (keepers/README.md "Localnet"). */
export function writeEnv(stateDir: string, dep: Deployment, path = join(LOCALNET_DIR, '.env.localnet')): void {
  const lines = [
    '# Written by `airbag localnet up` (scripts/localnet/up.sh). Localnet only: throwaway keys.',
    `AIRBAG_CLUSTER=localnet`,
    `AIRBAG_RPC_URL=${dep.rpcUrl}`,
    `AIRBAG_PROGRAM_IDS=${join(stateDir, 'program-ids.json')}`,
    `AIRBAG_USDC_MINT=${dep.usdcMint}`,
    `AIRBAG_KEYPAIR=${dep.keyFiles.prover}`,
    `AIRBAG_FACTORY_KEYPAIR=${dep.keyFiles.factory}`,
    `AIRBAG_KEEPER_KEYPAIR=${dep.keyFiles.keeper}`,
    `AIRBAG_STATE_DIR=${join(stateDir, 'keepers')}`,
    '# signed prints: the localnet oracle (Hermes-compatible; any key is accepted)',
    `HERMES_URL=${dep.oracleUrl}`,
    `HERMES_API_KEY=localnet`,
    '# the mainnet scrape/push reads would mix real prints with localnet-signed ones',
    `AIRBAG_SCRAPE=false`,
    `AIRBAG_PUSH_READS=false`,
    `AIRBAG_PRINT_RPC_URL=${dep.rpcUrl}`,
  ];
  writeFileSync(path, lines.join('\n') + '\n', { mode: 0o600 });
}

export async function localnetStatus(stateDir: string): Promise<Record<string, unknown>> {
  const dep = readDeployment(stateDir);
  const alive = await rpcAlive(dep.rpcUrl);
  const out: Record<string, unknown> = { rpcUrl: dep.rpcUrl, alive };
  if (!alive) return out;
  const clock = await rpcCall<{ value: { data: [string, string] } }>(dep.rpcUrl, 'getAccountInfo', ['SysvarC1ock11111111111111111111111111111111', { encoding: 'base64', commitment: 'confirmed' }]);
  const d = Buffer.from(clock.value.data[0], 'base64');
  out.slot = Number(d.readBigUInt64LE(0));
  out.clock = Number(d.readBigInt64LE(32));
  out.clockMinusWall = Number(d.readBigInt64LE(32)) - Math.floor(Date.now() / 1000);
  try {
    out.oracle = await (await fetch(`${dep.oracleUrl}/state.json`)).json();
  } catch {
    out.oracle = 'down';
  }
  return out;
}

export function localnetDown(stateDir: string): { validator: boolean; oracle: boolean } {
  return { oracle: stopOracle(stateDir), validator: stopValidator(stateDir) };
}

/**
 * Starts the rung-factory on the localnet grid (scripts/localnet/grid.json: the
 * Recoverable-first grid with 2-hour cover windows) and waits until every grid
 * rung is created, seeded, escrowed and has its lookup table.
 */
export async function startGrid(stateDir: string, o: { schedule?: string; expect?: number; timeoutS?: number; log?: (m: string, e?: Record<string, unknown>) => void } = {}): Promise<{ rungs: number; seconds: number }> {
  const { startProc } = await import('./procs.js');
  const { loadSnapshot } = await import('@airbag/archivist-prover/kit');
  const { rungAltAddresses } = await import('@airbag/sdk');
  const { tablesOf, tableContaining } = await import('../commands/common.js');
  const log = o.log ?? defaultLog;
  const dep = readDeployment(stateDir);
  const schedule = o.schedule ?? join(LOCALNET_DIR, 'grid.json');
  const p = await startProc('rung-factory', { stateDir, args: ['run', '--schedule', schedule] });
  log('rung-factory started', { pid: p.pid, schedule, log: p.log });
  const chain = new RpcChain(dep.rpcUrl, 'confirmed');
  const t0 = Date.now();
  const expect = o.expect ?? 10;
  for (;;) {
    const s = await loadSnapshot(chain, { ids: dep.programIds, usdcMint: dep.usdcMint, assets: [0, 1] });
    const tables = await tablesOf(chain, [dep.keys.factory, dep.keys.keeper]);
    const ready = [...s.rungs.values()].filter((r) => r.escrow && r.inventory && tableContaining(tables, rungAltAddresses(s.ctx, r.rk)));
    if (ready.length >= expect) {
      writeFileSync(join(stateDir, 'rungs.json'), JSON.stringify(ready.map((r) => ({ address: r.address, alt: Object.keys(tableContaining(tables, rungAltAddresses(s.ctx, r.rk))!)[0] })), null, 1));
      const seconds = Math.round((Date.now() - t0) / 1000);
      log('grid ready', { rungs: ready.length, seconds });
      return { rungs: ready.length, seconds };
    }
    if (Date.now() - t0 > (o.timeoutS ?? 420) * 1000) throw new Error(`grid not ready after ${o.timeoutS ?? 420} s (${ready.length}/${expect} rungs); see ${p.log}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
