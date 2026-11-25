/**
 * Starts and stops the localnet `solana-test-validator` (Agave 4.1.2 here) with
 * the genesis of genesis.ts. It binds to 127.0.0.1 only and keeps its ledger
 * under the git-ignored state directory.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { SLOTS_PER_EPOCH, WARP_SLOT } from './genesis.js';

export const AGAVE_BIN = join(homedir(), '.local/share/solana/install/active_release/bin');

export function agavePath(): string {
  return `${AGAVE_BIN}:${process.env.PATH ?? ''}`;
}

export interface ValidatorOptions {
  stateDir: string;
  accountsDir: string;
  extraArgs: string[];
  rpcPort?: number;
  faucetPort?: number;
  /** Slot to warp to (default WARP_SLOT, above every mainnet pin; the devnet rehearsal warps above devnet's). */
  warpSlot?: bigint;
}

export interface ValidatorInfo {
  pid: number;
  rpcUrl: string;
  ledger: string;
  log: string;
}

export async function rpcCall<T = unknown>(url: string, method: string, params: unknown[] = []): Promise<T> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

export async function rpcAlive(url: string): Promise<boolean> {
  try {
    return (await rpcCall<string>(url, 'getHealth')) === 'ok';
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts a fresh validator (the ledger is reset) and waits until it serves the warped slot. */
export async function startValidator(o: ValidatorOptions): Promise<ValidatorInfo> {
  const rpcPort = o.rpcPort ?? 8899;
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  if (await rpcAlive(rpcUrl)) throw new Error(`something already serves ${rpcUrl}; stop it first (scripts/localnet/down.sh)`);
  const ledger = join(o.stateDir, 'ledger');
  if (existsSync(ledger)) rmSync(ledger, { recursive: true });
  mkdirSync(o.stateDir, { recursive: true });
  const log = join(o.stateDir, 'validator.log');
  const args = [
    '--reset',
    '--ledger', ledger,
    '--bind-address', '127.0.0.1',
    '--rpc-port', String(rpcPort),
    '--faucet-port', String(o.faucetPort ?? 9900),
    '--slots-per-epoch', String(SLOTS_PER_EPOCH),
    '--warp-slot', String(o.warpSlot ?? WARP_SLOT),
    '--account-dir', o.accountsDir,
    '--limit-ledger-size', '50000000',
    ...o.extraArgs,
  ];
  writeFileSync(join(o.stateDir, 'validator.args.json'), JSON.stringify(args, null, 1));
  const fd = openSync(log, 'w');
  const child = spawn('solana-test-validator', args, { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, PATH: agavePath() } });
  closeSync(fd);
  child.unref();
  const pid = child.pid!;
  writeFileSync(join(o.stateDir, 'validator.pid'), String(pid));
  const t0 = Date.now();
  for (;;) {
    if (!pidAlive(pid)) throw new Error(`solana-test-validator exited; see ${log}:\n${readFileSync(log, 'utf8').split('\n').slice(-20).join('\n')}`);
    if (await rpcAlive(rpcUrl)) {
      const slot = await rpcCall<number>(rpcUrl, 'getSlot', [{ commitment: 'processed' }]).catch(() => 0);
      if (BigInt(slot) >= (o.warpSlot ?? WARP_SLOT)) break;
    }
    if (Date.now() - t0 > 180_000) throw new Error(`validator not ready after 180 s; see ${log}`);
    await sleep(500);
  }
  return { pid, rpcUrl, ledger, log };
}

export function stopValidator(stateDir: string): boolean {
  const f = join(stateDir, 'validator.pid');
  if (!existsSync(f)) return false;
  const pid = Number(readFileSync(f, 'utf8'));
  rmSync(f);
  if (!pidAlive(pid)) return false;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return false;
  }
  for (let i = 0; i < 40 && pidAlive(pid); i++) spawnSync('sleep', ['0.25']);
  if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
  return true;
}
