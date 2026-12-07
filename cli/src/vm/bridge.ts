/**
 * Client of clients/ts/vm-bridge: a child process holding the VM suite's LiteSVM
 * deployment (tests/litesvm `World`: our SBF programs from target/deploy next to
 * the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs, with the
 * pinned ProgramData slots). Same protocol as clients/ts/test/vm/bridge.ts: one
 * JSON command per line on stdin, one JSON reply per line on stdout.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { repo } from '../util/paths.js';

export const BRIDGE_BIN = repo('clients/ts/vm-bridge/target/debug/airbag-vm-bridge');
/**
 * Whether the bridge binary is built (the VM suites skip without it). scripts/qa.sh sets
 * AIRBAG_REQUIRE_VM=1: a missing bridge is then an error, never a silent skip.
 */
export const bridgeAvailable = (): boolean => {
  if (existsSync(BRIDGE_BIN)) return true;
  if (process.env.AIRBAG_REQUIRE_VM === '1') throw new Error(`AIRBAG_REQUIRE_VM=1 but the VM bridge is not built: ${BRIDGE_BIN} (node clients/ts/scripts/build-vm-bridge.mjs --offline)`);
  return false;
};

type Reply = Record<string, any> & { ok: boolean; error?: string };

export class VmBridge {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, (r: Reply) => void>();
  private next = 1;
  stderr = '';

  constructor() {
    this.proc = spawn(BRIDGE_BIN, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (d) => (this.stderr += d.toString()));
    createInterface({ input: this.proc.stdout }).on('line', (line) => {
      const r = JSON.parse(line) as Reply;
      const cb = this.pending.get(r.id);
      if (cb) {
        this.pending.delete(r.id);
        cb(r);
      }
    });
  }

  call(cmd: string, args: Record<string, unknown> = {}): Promise<Reply> {
    const id = this.next++;
    const body = JSON.stringify({ id, cmd, ...args }, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
    return new Promise((resolve, reject) => {
      this.pending.set(id, (r) => (r.ok ? resolve(r) : reject(new Error(`${cmd}: ${r.error}\n${this.stderr.slice(-2000)}`))));
      this.proc.stdin.write(body + '\n');
    });
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}
