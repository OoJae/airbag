/**
 * `Chain` over clients/ts/vm-bridge: the VM suite's LiteSVM deployment (our SBF
 * programs + the mainnet-dumped pm-AMM, SPL, Metaplex, Pyth and Wormhole ELFs).
 * The bridge is the SDK's (built by `pnpm --filter @airbag/sdk test:vm`); tests
 * skip when its binary is absent. LiteSVM has no getProgramAccounts, so this
 * adapter remembers every address any transaction touched (and every address it
 * was asked about) and filters those by owner and memcmp.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Address, Blockhash } from '@solana/kit';
import type { Lifetime, SignedWire } from '@airbag/sdk';

import { type AccountInfo, type Chain, type GpaFilter, type SendResult, parseFailure } from '../../src/kit/chain.js';

export const BRIDGE_BIN = fileURLToPath(new URL('../../../../clients/ts/vm-bridge/target/debug/airbag-vm-bridge', import.meta.url));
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
  private proc: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (r: Reply) => void>();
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

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'));

export class VmChain implements Chain {
  readonly kind = 'vm' as const;
  readonly known = new Set<string>();
  readonly results: (SendResult & { label?: string })[] = [];

  constructor(readonly vm: VmBridge) {}

  remember(addrs: readonly string[]): void {
    for (const a of addrs) this.known.add(a);
  }

  async getAccounts(addrs: Address[]): Promise<AccountInfo[]> {
    this.remember(addrs);
    if (!addrs.length) return [];
    const r = await this.vm.call('accounts', { addresses: addrs });
    return (r.accounts as ({ owner: string; data: string; lamports: number | string } | null)[]).map((a, i) =>
      a ? { address: addrs[i], exists: true, data: b64(a.data), owner: a.owner as Address, lamports: BigInt(a.lamports) } : { address: addrs[i], exists: false, data: new Uint8Array() },
    );
  }

  async getProgramAccounts(program: Address, filters: GpaFilter[]): Promise<AccountInfo[]> {
    const all = [...this.known] as Address[];
    const out: AccountInfo[] = [];
    for (let i = 0; i < all.length; i += 200) {
      for (const a of await this.getAccounts(all.slice(i, i + 200))) {
        if (!a.exists || a.owner !== program) continue;
        const ok = filters.every((f) => (f.dataSize !== undefined ? a.data.length === f.dataSize : f.memcmp ? f.memcmp.bytes.every((b, k) => a.data[f.memcmp!.offset + k] === b) : true));
        if (ok) out.push(a);
      }
    }
    return out;
  }

  async now(): Promise<bigint> {
    return BigInt((await this.vm.call('clock')).now);
  }
  async slot(): Promise<bigint> {
    return BigInt((await this.vm.call('clock')).slot);
  }
  async latestBlockhash(): Promise<Lifetime> {
    const c = await this.vm.call('clock');
    return { blockhash: c.blockhash as Blockhash, lastValidBlockHeight: 1n << 62n };
  }
  async balance(addr: Address): Promise<bigint> {
    const [a] = await this.getAccounts([addr]);
    return a.lamports ?? 0n;
  }
  async setTime(ts: bigint): Promise<void> {
    await this.vm.call('set_time', { ts });
  }

  async send(wire: SignedWire): Promise<SendResult> {
    const r = await this.vm.call('send', { tx: wire.base64 });
    const tx = r.tx as { transaction: { message: { accountKeys: string[] } }; meta: { loadedAddresses?: { writable: string[]; readonly: string[] } } } | undefined;
    if (tx) this.remember([...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])]);
    const logs = (r.logs ?? []) as string[];
    const res: SendResult = r.success
      ? { signature: wire.signature, ok: true, logs, cu: Number(r.cu), slot: BigInt(r.clock?.slot ?? 0), tx: r.tx }
      : { signature: wire.signature, ok: false, err: String(r.error), logs, cu: Number(r.cu), customCode: r.custom_code ?? parseFailure(logs).customCode, failedProgram: parseFailure(logs).failedProgram };
    this.results.push(res);
    return res;
  }

  async createAltDirect(label: string, addresses: Address[]): Promise<Address> {
    const r = await this.vm.call('create_alt', { label, addresses });
    this.remember([r.address as string, ...addresses]);
    return r.address as Address;
  }
}
