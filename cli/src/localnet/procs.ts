/**
 * Background processes of a localnet session (the two keepers and the indexer),
 * started with the keepers' localnet contract (scripts/localnet/.env.localnet),
 * each with a pid file and a log under the state directory.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { LOCALNET_DIR, repo } from '../util/paths.js';
import { pidAlive } from './validator.js';

export type ProcName = 'rung-factory' | 'archivist-prover' | 'indexer';

export function readEnvFile(path = join(LOCALNET_DIR, '.env.localnet')): Record<string, string> {
  const env: Record<string, string> = {};
  if (!existsSync(path)) throw new Error(`${path} not found: run scripts/localnet/up.sh`);
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith('#')) env[m[1]] = m[2];
  }
  return env;
}

export interface StartOptions {
  stateDir: string;
  args: string[];
  env?: Record<string, string>;
  /** Log file (default <state>/logs/<name>.log). */
  log?: string;
  /** Dotenv file merged under `env` (default scripts/localnet/.env.localnet; the devnet rehearsal passes its own). */
  envFile?: string;
}

const MAIN: Record<ProcName, string> = {
  'rung-factory': 'keepers/rung-factory/dist/main.js',
  'archivist-prover': 'keepers/archivist-prover/dist/main.js',
  indexer: 'indexer/dist/main.js',
};
const CWD: Record<ProcName, string> = { 'rung-factory': 'keepers/rung-factory', 'archivist-prover': 'keepers/archivist-prover', indexer: 'indexer' };

const pidFile = (stateDir: string, name: ProcName) => join(stateDir, 'procs', `${name}.pid`);

export function procRunning(stateDir: string, name: ProcName): number | undefined {
  const f = pidFile(stateDir, name);
  if (!existsSync(f)) return undefined;
  const pid = Number(readFileSync(f, 'utf8'));
  return pidAlive(pid) ? pid : undefined;
}

export async function startProc(name: ProcName, o: StartOptions): Promise<{ pid: number; log: string }> {
  await stopProc(o.stateDir, name);
  mkdirSync(join(o.stateDir, 'procs'), { recursive: true });
  mkdirSync(join(o.stateDir, 'logs'), { recursive: true });
  const log = o.log ?? join(o.stateDir, 'logs', `${name}.log`);
  const fd = openSync(log, 'a');
  const env = { ...process.env, ...readEnvFile(o.envFile), ...(o.env ?? {}) };
  const child = spawn(process.execPath, [repo(MAIN[name]), ...o.args], { cwd: repo(CWD[name]), env, detached: true, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  child.unref();
  writeFileSync(pidFile(o.stateDir, name), String(child.pid));
  return { pid: child.pid!, log };
}

export async function stopProc(stateDir: string, name: ProcName): Promise<boolean> {
  const f = pidFile(stateDir, name);
  if (!existsSync(f)) return false;
  const pid = Number(readFileSync(f, 'utf8'));
  rmSync(f);
  if (!pidAlive(pid)) return false;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 40 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
  return true;
}
